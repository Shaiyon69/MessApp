\set ON_ERROR_STOP on

-- a and b share a DM, c is a stranger, d shares a DM with a but has blocked a.
begin;
create extension if not exists pgtap with schema extensions;
select extensions.plan(1);
set local session_replication_role = replica;

insert into public.profiles (id, username, unique_tag, terms_version, terms_accepted_at) values
  ('00000000-0000-0000-0000-0000000002a0', 'chat-a', 'chat-a#0001', '2026-07-12', now()),
  ('00000000-0000-0000-0000-0000000002b0', 'chat-b', 'chat-b#0002', '2026-07-12', now()),
  ('00000000-0000-0000-0000-0000000002c0', 'chat-c', 'chat-c#0003', '2026-07-12', now()),
  ('00000000-0000-0000-0000-0000000002d0', 'chat-d', 'chat-d#0004', '2026-07-12', now());
insert into public.dm_rooms (id) values
  ('10000000-0000-0000-0000-0000000002ab'),
  ('10000000-0000-0000-0000-0000000002ad');
insert into public.dm_members (dm_room_id, profile_id) values
  ('10000000-0000-0000-0000-0000000002ab', '00000000-0000-0000-0000-0000000002a0'),
  ('10000000-0000-0000-0000-0000000002ab', '00000000-0000-0000-0000-0000000002b0'),
  ('10000000-0000-0000-0000-0000000002ad', '00000000-0000-0000-0000-0000000002a0'),
  ('10000000-0000-0000-0000-0000000002ad', '00000000-0000-0000-0000-0000000002d0');
insert into public.user_relationships (blocker_id, blocked_id) values
  ('00000000-0000-0000-0000-0000000002d0', '00000000-0000-0000-0000-0000000002a0');

set local session_replication_role = origin;

create function pg_temp.act_as(who text) returns void language sql as $$
  select set_config('request.jwt.claims',
    format('{"sub":"00000000-0000-0000-0000-0000000002%s","role":"authenticated"}', who), true);
$$;
create function pg_temp.dev(n text) returns uuid language sql as $$
  select ('d0000000-0000-0000-0000-0000000002' || n)::uuid;
$$;
create function pg_temp.keys(tag text, amount integer, with_fallback boolean) returns jsonb language sql as $$
  select jsonb_agg(jsonb_build_object(
    'key', rpad(tag || n, 43, 'A'), 'signature', repeat('S', 86), 'fallback', with_fallback and n = 0))
  from generate_series(case when with_fallback then 0 else 1 end, amount) n;
$$;
create function pg_temp.list(who text, version integer, variadic devices text[]) returns jsonb language sql as $$
  select jsonb_build_object('user', '00000000-0000-0000-0000-0000000002' || who, 'version', version,
    'devices', (select jsonb_agg(jsonb_build_object('id', pg_temp.dev(d))) from unnest(devices) d));
$$;
create function pg_temp.mail(variadic targets text[]) returns jsonb language sql as $$
  select coalesce(jsonb_agg(jsonb_build_object('to_user', '00000000-0000-0000-0000-0000000002' || left(t, 1) || '0',
    'to_device', pg_temp.dev(t), 'kind', 0, 'session', 's', 'body', 'cipher-' || t)), '[]') from unnest(targets) t;
$$;
create function pg_temp.versions(a integer, b integer) returns jsonb language sql as $$
  select jsonb_build_object('00000000-0000-0000-0000-0000000002a0', a, '00000000-0000-0000-0000-0000000002b0', b);
$$;
-- Runs a statement that must fail with this text in the error.
create function pg_temp.refused(statement text, expected text) returns void language plpgsql as $$
begin
  begin
    execute statement;
  exception when others then
    if sqlerrm not like '%' || expected || '%' then
      raise exception 'wrong error for %: %', statement, sqlerrm;
    end if;
    return;
  end;
  raise exception 'was allowed: %', statement;
end $$;

set local role authenticated;

-- Devices: a has two, b has two, d has one; a's third stays unapproved.
do $$
declare who text; n text;
begin
  foreach who in array array['a', 'b', 'd'] loop
    perform pg_temp.act_as(who || '0');
    foreach n in array array['1', '2'] loop
      perform public.chat_register_device(jsonb_build_object('id', pg_temp.dev(who || n)), 'PC');
      perform public.chat_upload_keys(pg_temp.dev(who || n), pg_temp.keys(who || n, 2, true));
    end loop;
    perform public.chat_publish_device_list(pg_temp.list(who || '0', 1, who || '1', who || '2'));
  end loop;
  perform pg_temp.act_as('a0');
  perform public.chat_register_device(jsonb_build_object('id', pg_temp.dev('a3')), 'Phone');

  perform pg_temp.refused($q$select public.chat_publish_device_list(pg_temp.list('b0', 2, 'b1'))$q$, 'another account');
  perform pg_temp.refused($q$select public.chat_publish_device_list(pg_temp.list('a0', 1, 'a1'))$q$, 'stale device list');
  perform pg_temp.refused($q$select public.chat_publish_device_list(pg_temp.list('a0', 3, 'a1'))$q$, 'stale device list');
  perform pg_temp.refused($q$select public.chat_publish_device_list(pg_temp.list('a0', 2, 'a1', 'b1'))$q$, 'unknown device');
  perform pg_temp.refused($q$select public.chat_upload_keys(pg_temp.dev('b1'), '[]')$q$, 'unknown device');
  perform pg_temp.refused($q$select public.chat_upload_keys(pg_temp.dev('a1'), pg_temp.keys('x', 101, false))$q$, 'too many one-time keys');
  perform pg_temp.refused($q$update public.chat_devices set approved = true$q$, 'permission denied');
  perform pg_temp.refused($q$insert into public.chat_accounts values ('00000000-0000-0000-0000-0000000002a0', 9, '{}')$q$, 'permission denied');
  perform pg_temp.refused($q$delete from public.chat_one_time_keys$q$, 'permission denied');
  perform pg_temp.refused($q$select 1 from public.chat_key_claims$q$, 'permission denied');
end $$;

-- Claiming: each one-time key once, then the fallback key again and again.
do $$
declare
  ask jsonb := jsonb_build_array(
    jsonb_build_object('user', '00000000-0000-0000-0000-0000000002b0', 'device', pg_temp.dev('b1')));
  got text[] := '{}';
  fallback_key text := rpad('b10', 43, 'A');
begin
  perform pg_temp.act_as('a0');
  for i in 1..4 loop
    got := got || (public.chat_claim_keys(ask) -> pg_temp.dev('b1')::text ->> 'key');
  end loop;
  if got[1] = got[2] or fallback_key in (got[1], got[2]) or got[3] <> fallback_key or got[4] <> fallback_key then
    raise exception 'one-time keys were not handed out once each: %', got;
  end if;

  -- The limit: with plenty of keys, claim 21 gets the fallback key.
  perform pg_temp.act_as('b0');
  perform public.chat_upload_keys(pg_temp.dev('b1'), pg_temp.keys('more', 40, false));
  perform pg_temp.act_as('a0');
  for i in 3..20 loop
    if (public.chat_claim_keys(ask) -> pg_temp.dev('b1')::text ->> 'fallback')::boolean then
      raise exception 'claim % was limited too early', i;
    end if;
  end loop;
  if not (public.chat_claim_keys(ask) -> pg_temp.dev('b1')::text ->> 'fallback')::boolean then
    raise exception 'one person could use up all one-time keys';
  end if;

  perform pg_temp.act_as('c0');
  if public.chat_claim_keys(ask) <> '{}' then raise exception 'stranger claimed a key'; end if;
  perform pg_temp.act_as('a0');
  if public.chat_claim_keys(jsonb_build_array(
    jsonb_build_object('user', '00000000-0000-0000-0000-0000000002d0', 'device', pg_temp.dev('d1')),
    jsonb_build_object('user', '00000000-0000-0000-0000-0000000002a0', 'device', pg_temp.dev('a3')))) <> '{}' then
    raise exception 'claimed a key of a blocked contact or an unapproved device';
  end if;
end $$;

-- Sending.
do $$
declare
  room constant text := $q$'10000000-0000-0000-0000-0000000002ab', gen_random_uuid(), $q$;
begin
  perform pg_temp.act_as('a0');
  perform public.chat_send_message('10000000-0000-0000-0000-0000000002ab', '20000000-0000-0000-0000-000000000201',
    pg_temp.dev('a1'), pg_temp.versions(1, 1), pg_temp.mail('a2', 'b1', 'b2'), 'backup-a');
  perform public.chat_send('10000000-0000-0000-0000-0000000002ab', '20000000-0000-0000-0000-000000000202',
    pg_temp.dev('a1'), pg_temp.versions(1, 1), pg_temp.mail('b1'));
  perform public.chat_send('10000000-0000-0000-0000-0000000002ab', '20000000-0000-0000-0000-000000000203',
    pg_temp.dev('a1'), pg_temp.versions(1, 1), pg_temp.mail('b1'), null, now() - interval '1 second');
  if (select count(*) from public.chat_envelopes) <> 1 then raise exception 'sender can read the peer''s mail'; end if;

  perform pg_temp.refused('select public.chat_send(' || room || $q$pg_temp.dev('a1'), pg_temp.versions(1, 2), pg_temp.mail('b1'))$q$, 'stale device list');
  perform pg_temp.refused('select public.chat_send(' || room || $q$pg_temp.dev('a1'), '{}', pg_temp.mail('b1'))$q$, 'stale device list');
  perform pg_temp.refused('select public.chat_send(' || room || $q$pg_temp.dev('a3'), pg_temp.versions(1, 1), pg_temp.mail('b1'))$q$, 'unknown sending device');
  perform pg_temp.refused('select public.chat_send(' || room || $q$pg_temp.dev('b1'), pg_temp.versions(1, 1), pg_temp.mail('b2'))$q$, 'unknown sending device');
  perform pg_temp.refused('select public.chat_send(' || room || $q$pg_temp.dev('a1'), pg_temp.versions(1, 1), pg_temp.mail('d1'))$q$, 'unknown receiving device');
  perform pg_temp.refused('select public.chat_send(' || room || $q$pg_temp.dev('a1'), pg_temp.versions(1, 1), pg_temp.mail('a3'))$q$, 'unknown receiving device');
  perform pg_temp.refused($q$select public.chat_send('10000000-0000-0000-0000-0000000002ad', gen_random_uuid(), pg_temp.dev('a1'), '{}', '[]')$q$, 'blocked');
  perform pg_temp.refused($q$insert into public.chat_envelopes (to_user) values ('00000000-0000-0000-0000-0000000002b0')$q$, 'permission denied');

  -- A refused send leaves no message behind.
  perform pg_temp.refused($q$select public.chat_send_message('10000000-0000-0000-0000-0000000002ab', '20000000-0000-0000-0000-000000000204',
    pg_temp.dev('a1'), pg_temp.versions(1, 9), '[]', 'x')$q$, 'stale device list');
  if (select count(*) from public.messages) <> 1 then raise exception 'a refused send left a message'; end if;

  perform pg_temp.act_as('c0');
  perform pg_temp.refused('select public.chat_send(' || room || $q$pg_temp.dev('a1'), '{}', '[]')$q$, 'not a member');
  perform pg_temp.refused('select public.chat_send_message(' || room || $q$pg_temp.dev('a1'), '{}', '[]', 'x')$q$, 'row-level security');
end $$;

-- Reading: only the recipient, only their own backup, nothing expired.
do $$
declare changed integer;
begin
  perform pg_temp.act_as('b0');
  if (select count(*) from public.chat_envelopes) <> 3 then raise exception 'recipient mail is wrong'; end if;
  if (select count(*) from public.chat_accounts) <> 2 then raise exception 'recipient should see own and contact lists'; end if;
  if exists (select 1 from public.chat_devices where profile_id <> auth.uid()) then raise exception 'saw a contact''s device names'; end if;
  if exists (select 1 from public.message_backup) then raise exception 'read someone else''s backup'; end if;
  insert into public.message_backup (profile_id, message_id, dm_room_id, body)
  values (auth.uid(), '20000000-0000-0000-0000-000000000201', '10000000-0000-0000-0000-0000000002ab', 'backup-b');
  perform pg_temp.refused($q$insert into public.message_backup (profile_id, message_id, dm_room_id, body)
    values ('00000000-0000-0000-0000-0000000002a0', gen_random_uuid(), '10000000-0000-0000-0000-0000000002ab', 'x')$q$, 'row-level security');
  perform pg_temp.refused($q$insert into public.message_backup (profile_id, message_id, dm_room_id, body)
    values (auth.uid(), gen_random_uuid(), '10000000-0000-0000-0000-0000000002ad', 'x')$q$, 'row-level security');
  insert into public.recovery_backup (profile_id, body) values (auth.uid(), 'sealed');
  delete from public.chat_envelopes where message_id = '20000000-0000-0000-0000-000000000202';
  get diagnostics changed = row_count;
  if changed <> 1 then raise exception 'recipient could not clear their mail'; end if;

  perform pg_temp.act_as('c0');
  if exists (select 1 from public.chat_envelopes) or exists (select 1 from public.chat_accounts)
    or exists (select 1 from public.message_backup) or exists (select 1 from public.recovery_backup)
    or exists (select 1 from public.chat_one_time_keys) then
    raise exception 'stranger could read chat rows';
  end if;
  delete from public.chat_envelopes;
  get diagnostics changed = row_count;
  if changed <> 0 then raise exception 'stranger deleted mail'; end if;

  perform pg_temp.act_as('a0');
  if exists (select 1 from public.recovery_backup) then raise exception 'contact could read a recovery backup'; end if;
end $$;

-- Removing a device drops its keys and mail, and older senders are refused.
do $$
begin
  perform pg_temp.act_as('b0');
  perform public.chat_publish_device_list(pg_temp.list('b0', 2, 'b1'));
  if exists (select 1 from public.chat_devices where id = pg_temp.dev('b2'))
    or exists (select 1 from public.chat_envelopes where to_device = pg_temp.dev('b2'))
    or exists (select 1 from public.chat_one_time_keys where device_id = pg_temp.dev('b2')) then
    raise exception 'a removed device left rows behind';
  end if;
  perform pg_temp.act_as('a0');
  perform pg_temp.refused($q$select public.chat_send('10000000-0000-0000-0000-0000000002ab', gen_random_uuid(),
    pg_temp.dev('a1'), pg_temp.versions(1, 1), pg_temp.mail('b1', 'b2'))$q$, 'stale device list');
  delete from public.chat_devices where id in (pg_temp.dev('a1'), pg_temp.dev('a3'));
  if (select count(*) from public.chat_devices) <> 2 then raise exception 'only a pending device may be deleted directly'; end if;

  update public.messages set is_deleted = true where id = '20000000-0000-0000-0000-000000000201';
end $$;

reset role;
do $$
begin
  if exists (select 1 from public.message_backup) or exists (
    select 1 from public.chat_envelopes where message_id = '20000000-0000-0000-0000-000000000201') then
    raise exception 'a deleted message kept a copy';
  end if;
end $$;

set local role anon;
select pg_temp.refused('select 1 from public.chat_accounts', 'permission denied');
select pg_temp.refused('select 1 from public.chat_envelopes', 'permission denied');
select pg_temp.refused($q$select public.chat_claim_keys('[]')$q$, 'permission denied');

reset role;
select extensions.pass('chat end-to-end encryption assertions passed');
select * from extensions.finish();
rollback;
