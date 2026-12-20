-- Per-device end-to-end encrypted DMs (plan 2026-12-16, milestone 2). Crypto and
-- formats: shaiyon-core/crates/shaiyon-ratchet. Adds only; nothing old changes.
--
-- The server stores public keys, ciphertext and routing. It checks who may write,
-- not signatures: clients verify those and must not trust a device, key or list
-- because the server returned it.

create table if not exists public.chat_accounts (
  profile_id uuid primary key references public.profiles (id) on delete cascade,
  version bigint not null check (version > 0),
  -- The signed DeviceList, as the client made it.
  device_list jsonb not null check (pg_column_size(device_list) <= 20000),
  updated_at timestamptz not null default now()
);

create table if not exists public.chat_devices (
  profile_id uuid not null references public.profiles (id) on delete cascade,
  id uuid not null,
  -- The PublicDevice, for an existing device to approve.
  public jsonb not null check (pg_column_size(public) <= 2000),
  name text not null check (char_length(name) between 1 and 60),
  -- True while the device is in the published list.
  approved boolean not null default false,
  created_at timestamptz not null default now(),
  primary key (profile_id, id)
);

create table if not exists public.chat_one_time_keys (
  profile_id uuid not null,
  device_id uuid not null,
  key text not null check (key ~ '^[A-Za-z0-9+/]{43}$'),
  signature text not null check (signature ~ '^[A-Za-z0-9+/]{86}$'),
  fallback boolean not null default false,
  created_at timestamptz not null default now(),
  primary key (profile_id, device_id, key),
  foreign key (profile_id, device_id) references public.chat_devices (profile_id, id) on delete cascade
);
create unique index if not exists chat_one_time_keys_fallback_idx
  on public.chat_one_time_keys (profile_id, device_id) where fallback;

create table if not exists public.chat_key_claims (
  claimer_id uuid not null references public.profiles (id) on delete cascade,
  device_id uuid not null,
  created_at timestamptz not null default now()
);
create index if not exists chat_key_claims_claimer_idx
  on public.chat_key_claims (claimer_id, device_id, created_at);

-- A mailbox per device. A device deletes its envelopes once it has saved them.
create table if not exists public.chat_envelopes (
  id bigint generated always as identity primary key,
  to_user uuid not null,
  to_device uuid not null,
  from_user uuid not null references public.profiles (id) on delete cascade,
  from_device uuid not null,
  dm_room_id uuid not null references public.dm_rooms (id) on delete cascade,
  -- No foreign key: edits, reactions and resends have no row in messages.
  message_id uuid not null,
  -- 0 and 1 are Olm messages, 2 is a signed ResendRequest.
  kind smallint not null check (kind in (0, 1, 2)),
  session text not null check (char_length(session) <= 100),
  body text not null check (char_length(body) between 1 and 200000),
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  foreign key (to_user, to_device) references public.chat_devices (profile_id, id) on delete cascade
);
create index if not exists chat_envelopes_mailbox_idx on public.chat_envelopes (to_user, to_device, id);
create index if not exists chat_envelopes_message_idx on public.chat_envelopes (message_id);
create index if not exists chat_envelopes_created_idx on public.chat_envelopes (created_at);
create index if not exists chat_envelopes_from_user_idx on public.chat_envelopes (from_user);
create index if not exists chat_envelopes_dm_room_idx on public.chat_envelopes (dm_room_id);

-- History, encrypted with the user's backup key.
create table if not exists public.message_backup (
  profile_id uuid not null references public.profiles (id) on delete cascade,
  message_id uuid not null,
  dm_room_id uuid not null references public.dm_rooms (id) on delete cascade,
  body text not null check (char_length(body) between 1 and 200000),
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (profile_id, message_id)
);
create index if not exists message_backup_room_idx on public.message_backup (profile_id, dm_room_id, created_at desc);
create index if not exists message_backup_message_idx on public.message_backup (message_id);
create index if not exists message_backup_dm_room_idx on public.message_backup (dm_room_id);

-- RecoverySecrets, encrypted with the recovery code.
create table if not exists public.recovery_backup (
  profile_id uuid primary key references public.profiles (id) on delete cascade,
  body text not null check (char_length(body) between 1 and 100000),
  updated_at timestamptz not null default now()
);

-- Set on messages in the new format. The text is in the envelopes and the backup.
alter table public.messages add column if not exists sender_device uuid;

-- Access ------------------------------------------------------------------------

create or replace function public.shares_dm(other_id uuid)
returns boolean
language sql stable security definer
set search_path to 'public', 'pg_temp'
as $$
  select exists (
    select 1
    from public.dm_members mine
    join public.dm_members theirs on theirs.dm_room_id = mine.dm_room_id
    where mine.profile_id = auth.uid() and theirs.profile_id = other_id
  );
$$;

alter table public.chat_accounts enable row level security;
alter table public.chat_devices enable row level security;
alter table public.chat_one_time_keys enable row level security;
alter table public.chat_key_claims enable row level security;
alter table public.chat_envelopes enable row level security;
alter table public.message_backup enable row level security;
alter table public.recovery_backup enable row level security;

drop policy if exists "chat_accounts_select_contact" on public.chat_accounts;
create policy "chat_accounts_select_contact" on public.chat_accounts
for select to authenticated
using (profile_id = (select auth.uid()) or public.shares_dm(profile_id));

drop policy if exists "chat_devices_select_owner" on public.chat_devices;
create policy "chat_devices_select_owner" on public.chat_devices
for select to authenticated
using (profile_id = (select auth.uid()));

-- Refusing a new device. An approved one goes away by publishing a list without it.
drop policy if exists "chat_devices_delete_pending" on public.chat_devices;
create policy "chat_devices_delete_pending" on public.chat_devices
for delete to authenticated
using (profile_id = (select auth.uid()) and not approved);

drop policy if exists "chat_one_time_keys_select_owner" on public.chat_one_time_keys;
create policy "chat_one_time_keys_select_owner" on public.chat_one_time_keys
for select to authenticated
using (profile_id = (select auth.uid()));

drop policy if exists "chat_envelopes_select_recipient" on public.chat_envelopes;
create policy "chat_envelopes_select_recipient" on public.chat_envelopes
for select to authenticated
using (to_user = (select auth.uid()) and (expires_at is null or expires_at > now()));

drop policy if exists "chat_envelopes_delete_recipient" on public.chat_envelopes;
create policy "chat_envelopes_delete_recipient" on public.chat_envelopes
for delete to authenticated
using (to_user = (select auth.uid()));

drop policy if exists "message_backup_select_owner" on public.message_backup;
create policy "message_backup_select_owner" on public.message_backup
for select to authenticated
using (profile_id = (select auth.uid()) and (expires_at is null or expires_at > now()));

drop policy if exists "message_backup_insert_owner" on public.message_backup;
create policy "message_backup_insert_owner" on public.message_backup
for insert to authenticated
with check (profile_id = (select auth.uid()) and public.is_dm_member(dm_room_id));

drop policy if exists "message_backup_update_owner" on public.message_backup;
create policy "message_backup_update_owner" on public.message_backup
for update to authenticated
using (profile_id = (select auth.uid()))
with check (profile_id = (select auth.uid()) and public.is_dm_member(dm_room_id));

drop policy if exists "message_backup_delete_owner" on public.message_backup;
create policy "message_backup_delete_owner" on public.message_backup
for delete to authenticated
using (profile_id = (select auth.uid()));

drop policy if exists "recovery_backup_owner" on public.recovery_backup;
create policy "recovery_backup_owner" on public.recovery_backup
for all to authenticated
using (profile_id = (select auth.uid()))
with check (profile_id = (select auth.uid()));

revoke all on table
  public.chat_accounts, public.chat_devices, public.chat_one_time_keys, public.chat_key_claims,
  public.chat_envelopes, public.message_backup, public.recovery_backup
from public, anon, authenticated;
grant select on table public.chat_accounts, public.chat_one_time_keys to authenticated;
grant select, delete on table public.chat_devices, public.chat_envelopes to authenticated;
grant select, insert, update, delete on table public.message_backup, public.recovery_backup to authenticated;

-- Devices and keys --------------------------------------------------------------

create or replace function public.chat_register_device(p_public jsonb, p_name text)
returns void
language plpgsql security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  actor uuid := auth.uid();
begin
  if actor is null then raise exception 'authentication required'; end if;
  perform pg_advisory_xact_lock(hashtextextended('chat-devices:' || actor, 0));
  if (select count(*) from public.chat_devices where profile_id = actor) >= 20 then
    raise exception 'too many devices';
  end if;
  insert into public.chat_devices (profile_id, id, public, name)
  values (actor, (p_public ->> 'id')::uuid, p_public, p_name);
  perform public.realtime_notify('user:' || actor, 'chat_devices', '{}');
end
$$;

-- p_list is a signed DeviceList with the next version. Devices it leaves out are
-- deleted with their keys and mail.
create or replace function public.chat_publish_device_list(p_list jsonb)
returns void
language plpgsql security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  actor uuid := auth.uid();
  new_version bigint := (p_list ->> 'version')::bigint;
  ids uuid[];
begin
  if actor is null then raise exception 'authentication required'; end if;
  if p_list ->> 'user' is distinct from actor::text then
    raise exception 'device list belongs to another account';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('chat-devices:' || actor, 0));
  if new_version is distinct from
    coalesce((select version from public.chat_accounts where profile_id = actor), 0) + 1 then
    raise exception 'stale device list' using errcode = 'PT409';
  end if;

  select array_agg(distinct (d ->> 'id')::uuid) into ids
  from jsonb_array_elements(p_list -> 'devices') d;
  if coalesce(cardinality(ids), 0) = 0 or cardinality(ids) <>
    (select count(*) from public.chat_devices where profile_id = actor and id = any (ids)) then
    raise exception 'unknown device in list';
  end if;

  insert into public.chat_accounts (profile_id, version, device_list)
  values (actor, new_version, p_list)
  on conflict (profile_id) do update
  set version = excluded.version, device_list = excluded.device_list, updated_at = now();

  delete from public.chat_devices where profile_id = actor and approved and id <> all (ids);
  update public.chat_devices set approved = true where profile_id = actor and id = any (ids) and not approved;
  perform public.realtime_notify('user:' || actor, 'chat_devices', '{}');
end
$$;

-- Returns how many one-time keys the device has on the server.
create or replace function public.chat_upload_keys(p_device uuid, p_keys jsonb)
returns integer
language plpgsql security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  actor uuid := auth.uid();
  total integer;
begin
  -- The row lock also keeps two uploads from passing the limit together.
  perform 1 from public.chat_devices where profile_id = actor and id = p_device for update;
  if not found then raise exception 'unknown device'; end if;

  if exists (select 1 from jsonb_array_elements(p_keys) k where (k ->> 'fallback')::boolean) then
    delete from public.chat_one_time_keys where profile_id = actor and device_id = p_device and fallback;
  end if;
  insert into public.chat_one_time_keys (profile_id, device_id, key, signature, fallback)
  select actor, p_device, k ->> 'key', k ->> 'signature', coalesce((k ->> 'fallback')::boolean, false)
  from jsonb_array_elements(p_keys) k
  on conflict (profile_id, device_id, key) do nothing;

  select count(*) into total from public.chat_one_time_keys
  where profile_id = actor and device_id = p_device and not fallback;
  if total > 100 then raise exception 'too many one-time keys'; end if;
  return total;
end
$$;

-- p_devices: [{"user": uuid, "device": uuid}]. Returns {device: SignedKey}, without
-- the devices the caller may not write to. After 20 claims in an hour for one
-- device the caller gets its fallback key, so nobody can use up a person's keys.
create or replace function public.chat_claim_keys(p_devices jsonb)
returns jsonb
language plpgsql security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  actor uuid := auth.uid();
  target record;
  claimed public.chat_one_time_keys;
  result jsonb := '{}';
begin
  if actor is null then raise exception 'authentication required'; end if;
  if jsonb_array_length(p_devices) > 50 then raise exception 'too many devices'; end if;
  perform pg_advisory_xact_lock(hashtextextended('chat-claims:' || actor, 0));
  delete from public.chat_key_claims where claimer_id = actor and created_at < now() - interval '1 hour';

  for target in
    select distinct d.profile_id, d.id
    from jsonb_array_elements(p_devices) p
    join public.chat_devices d on d.profile_id = (p ->> 'user')::uuid and d.id = (p ->> 'device')::uuid
    where d.approved
      and (d.profile_id = actor or (public.shares_dm(d.profile_id) and not public.users_blocked(actor, d.profile_id)))
  loop
    claimed := null;
    if (select count(*) from public.chat_key_claims where claimer_id = actor and device_id = target.id) < 20 then
      delete from public.chat_one_time_keys k
      where (k.profile_id, k.device_id, k.key) = (
        select o.profile_id, o.device_id, o.key
        from public.chat_one_time_keys o
        where o.profile_id = target.profile_id and o.device_id = target.id and not o.fallback
        order by o.created_at
        limit 1
        for update skip locked
      )
      returning * into claimed;
    end if;

    if claimed.key is not null then
      insert into public.chat_key_claims (claimer_id, device_id) values (actor, target.id);
    else
      select * into claimed from public.chat_one_time_keys
      where profile_id = target.profile_id and device_id = target.id and fallback;
    end if;
    if claimed.key is not null then
      result := result || jsonb_build_object(target.id, jsonb_build_object(
        'key', claimed.key, 'fallback', claimed.fallback, 'signature', claimed.signature));
    end if;
  end loop;
  return result;
end
$$;

-- Sending -----------------------------------------------------------------------

-- Delivers envelopes with no row in messages: edits, reactions, resends and resend
-- requests. p_versions is {profile id: device list version the sender used}; any
-- mismatch refuses the whole send, so a removed device gets nothing new.
create or replace function public.chat_send(
  p_room uuid,
  p_message uuid,
  p_from_device uuid,
  p_versions jsonb,
  p_envelopes jsonb,
  p_backup text default null,
  p_expires_at timestamptz default null
)
returns void
language plpgsql security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  actor uuid := auth.uid();
  delivered integer;
begin
  if actor is null then raise exception 'authentication required'; end if;
  if not public.is_dm_member(p_room) then raise exception 'not a member of this chat'; end if;
  if exists (
    select 1 from public.dm_members m
    where m.dm_room_id = p_room and m.profile_id <> actor and public.users_blocked(actor, m.profile_id)
  ) then
    raise exception 'direct messages are blocked';
  end if;
  if jsonb_array_length(p_envelopes) > 50 then raise exception 'too many envelopes'; end if;

  -- Holds the lists still until the envelopes are in.
  perform 1 from public.chat_accounts a
  join public.dm_members m on m.profile_id = a.profile_id
  where m.dm_room_id = p_room
  order by a.profile_id
  for share of a;
  if exists (
    select 1 from public.dm_members m
    left join public.chat_accounts a on a.profile_id = m.profile_id
    where m.dm_room_id = p_room
      and coalesce(a.version, 0) <> coalesce((p_versions ->> m.profile_id::text)::bigint, 0)
  ) then
    raise exception 'stale device list' using errcode = 'PT409';
  end if;
  if not exists (
    select 1 from public.chat_devices where profile_id = actor and id = p_from_device and approved
  ) then
    raise exception 'unknown sending device';
  end if;

  insert into public.chat_envelopes
    (to_user, to_device, from_user, from_device, dm_room_id, message_id, kind, session, body, expires_at)
  select d.profile_id, d.id, actor, p_from_device, p_room, p_message,
    (e ->> 'kind')::smallint, e ->> 'session', e ->> 'body', p_expires_at
  from jsonb_array_elements(p_envelopes) e
  join public.chat_devices d
    on d.profile_id = (e ->> 'to_user')::uuid and d.id = (e ->> 'to_device')::uuid and d.approved
  where exists (
    select 1 from public.dm_members m where m.dm_room_id = p_room and m.profile_id = d.profile_id
  );
  get diagnostics delivered = row_count;
  if delivered <> jsonb_array_length(p_envelopes) then raise exception 'unknown receiving device'; end if;

  if p_backup is not null then
    insert into public.message_backup (profile_id, message_id, dm_room_id, body, expires_at)
    values (actor, p_message, p_room, p_backup, p_expires_at);
  end if;

  perform public.realtime_notify('user:' || t.to_user, 'chat_envelopes', '{}')
  from (select distinct e ->> 'to_user' as to_user from jsonb_array_elements(p_envelopes) e) t;

  -- Mail nobody fetched. A few per send, because this project runs no scheduler.
  delete from public.chat_envelopes where id in (
    select id from public.chat_envelopes
    where created_at < now() - interval '45 days'
    order by created_at
    limit 20
    for update skip locked
  );
end
$$;

-- A message people see in the chat. Runs as the caller, so the insert passes the
-- same policies as any other message. Apps without the new format show the text below.
create or replace function public.chat_send_message(
  p_room uuid,
  p_message uuid,
  p_from_device uuid,
  p_versions jsonb,
  p_envelopes jsonb,
  p_backup text,
  p_origin text default 'chimaera',
  p_expires_at timestamptz default null
)
returns void
language plpgsql security invoker
set search_path to 'public', 'pg_temp'
as $$
begin
  insert into public.messages
    (id, dm_room_id, profile_id, content, is_encrypted, origin, expires_at, sender_device)
  values
    (p_message, p_room, auth.uid(), 'Update Chimaera to read this message', true, p_origin, p_expires_at, p_from_device);
  perform public.chat_send(p_room, p_message, p_from_device, p_versions, p_envelopes, p_backup, p_expires_at);
end
$$;

-- "Delete for everyone" also removes undelivered copies and every backup.
create or replace function public.chat_forget_message()
returns trigger
language plpgsql security definer
set search_path to 'public', 'pg_temp'
as $$
begin
  delete from public.chat_envelopes where message_id = old.id and dm_room_id = old.dm_room_id;
  delete from public.message_backup where message_id = old.id and dm_room_id = old.dm_room_id;
  return null;
end
$$;

drop trigger if exists chat_forget_message_delete on public.messages;
create trigger chat_forget_message_delete
  after delete on public.messages
  for each row when (old.sender_device is not null)
  execute function public.chat_forget_message();

drop trigger if exists chat_forget_message_update on public.messages;
create trigger chat_forget_message_update
  after update of is_deleted on public.messages
  for each row when (old.sender_device is not null and new.is_deleted and not coalesce(old.is_deleted, false))
  execute function public.chat_forget_message();

revoke all on function public.shares_dm(uuid) from public, anon;
revoke all on function public.chat_register_device(jsonb, text) from public, anon;
revoke all on function public.chat_publish_device_list(jsonb) from public, anon;
revoke all on function public.chat_upload_keys(uuid, jsonb) from public, anon;
revoke all on function public.chat_claim_keys(jsonb) from public, anon;
revoke all on function public.chat_send(uuid, uuid, uuid, jsonb, jsonb, text, timestamptz) from public, anon;
revoke all on function public.chat_send_message(uuid, uuid, uuid, jsonb, jsonb, text, text, timestamptz) from public, anon;
revoke all on function public.chat_forget_message() from public, anon, authenticated;
grant execute on function public.shares_dm(uuid) to authenticated;
grant execute on function public.chat_register_device(jsonb, text) to authenticated;
grant execute on function public.chat_publish_device_list(jsonb) to authenticated;
grant execute on function public.chat_upload_keys(uuid, jsonb) to authenticated;
grant execute on function public.chat_claim_keys(jsonb) to authenticated;
grant execute on function public.chat_send(uuid, uuid, uuid, jsonb, jsonb, text, timestamptz) to authenticated;
grant execute on function public.chat_send_message(uuid, uuid, uuid, jsonb, jsonb, text, text, timestamptz) to authenticated;
