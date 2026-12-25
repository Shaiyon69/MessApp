-- A call rings over Realtime, which reaches only an app that is open. This also tells
-- Chimaera's Android phones through the push webhook, and tells them when it stops.
-- Deploy the send-message-push function first: the older one refuses these events.

create table if not exists public.call_rings (
  -- The caller's id in the call, the same one the Realtime ring carries.
  id uuid primary key,
  dm_room_id uuid not null references public.dm_rooms(id) on delete cascade,
  caller_id uuid not null references public.profiles(id) on delete cascade,
  is_video boolean not null default false,
  state text not null default 'ringing' check (state in ('ringing', 'missed', 'ended')),
  created_at timestamptz not null default now()
);

create index if not exists call_rings_caller_idx on public.call_rings (caller_id, created_at);
create index if not exists call_rings_dm_room_idx on public.call_rings (dm_room_id);

-- Only the functions below and the service role touch it.
alter table public.call_rings enable row level security;
revoke all on public.call_rings from public, anon, authenticated;

create or replace function public.notify_call_push()
returns trigger
language plpgsql
security definer
set search_path = public, extensions, net, vault, pg_temp
as $$
declare
  webhook_secret text;
begin
  select decrypted_secret into webhook_secret
  from vault.decrypted_secrets
  where name = 'push_webhook_secret';

  if webhook_secret is null then
    raise warning 'push_webhook_secret missing in vault; skipping call push';
    return new;
  end if;

  perform net.http_post(
    url := 'https://boxhdygkyopixoejztuk.supabase.co/functions/v1/send-message-push',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-messapp-webhook-secret', webhook_secret
    ),
    -- INSERT also for a change of state: the function reads the row's current one.
    body := jsonb_build_object(
      'type', 'INSERT',
      'schema', 'public',
      'table', 'call_rings',
      'record', jsonb_build_object('id', new.id)
    ),
    timeout_milliseconds := 5000
  );
  return new;
end;
$$;

revoke all on function public.notify_call_push() from public, anon, authenticated;

drop trigger if exists call_rings_push_webhook on public.call_rings;
create trigger call_rings_push_webhook
after insert or update of state on public.call_rings
for each row execute function public.notify_call_push();

-- The caller's app calls this once when it starts to ring.
create or replace function public.ring_phones(target_room_id uuid, call_id uuid, is_video boolean default false)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  caller uuid := auth.uid();
begin
  if caller is null then raise exception 'authentication required'; end if;
  if call_id is null or not exists (
    select 1 from public.dm_members where dm_room_id = target_room_id and profile_id = caller
  ) then
    raise exception 'conversation not found';
  end if;

  -- One at a time per caller, or calls sent together would each miss the others in the count.
  perform pg_advisory_xact_lock(hashtextextended('call_rings:' || caller::text, 0));
  delete from public.call_rings
  where caller_id = caller and created_at < now() - interval '1 hour';
  -- A redial loop must not keep someone's phone ringing.
  if (
    select count(*) from public.call_rings
    where caller_id = caller and created_at > now() - interval '1 minute'
  ) >= 4 then
    return;
  end if;

  insert into public.call_rings(id, dm_room_id, caller_id, is_video)
  values (call_id, target_room_id, caller, coalesce(is_video, false))
  on conflict (id) do nothing;
end;
$$;

revoke all on function public.ring_phones(uuid, uuid, boolean) from public, anon;
grant execute on function public.ring_phones(uuid, uuid, boolean) to authenticated;

-- And this when it stops: answered or declined, or `missed`.
create or replace function public.stop_ringing_phones(call_id uuid, missed boolean default false)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if auth.uid() is null then raise exception 'authentication required'; end if;
  update public.call_rings
  set state = case when missed then 'missed' else 'ended' end
  where id = call_id and caller_id = auth.uid() and state = 'ringing';
end;
$$;

revoke all on function public.stop_ringing_phones(uuid, boolean) from public, anon;
grant execute on function public.stop_ringing_phones(uuid, boolean) to authenticated;
