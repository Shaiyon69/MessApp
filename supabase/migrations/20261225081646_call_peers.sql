-- Everything a device says on a call's Realtime topic, its member included, is its own word:
-- anyone who may open the topic could pose as another member. This keeps, from auth.uid(),
-- who each call id belongs to and the key that device signs with. Chimaera shows and
-- connects only to peers whose signature fits.
-- Deploy this before the client that signs: it cannot join a call without it.

create table if not exists public.call_peers (
  -- A device's id in one call; new each time it joins.
  id uuid primary key,
  topic text not null,
  profile_id uuid not null references public.profiles(id) on delete cascade,
  -- ECDSA P-256, SPKI, base64.
  public_key text not null check (length(public_key) between 80 and 200),
  created_at timestamptz not null default now()
);

create index if not exists call_peers_profile_idx on public.call_peers (profile_id, created_at);

alter table public.call_peers enable row level security;
revoke all on public.call_peers from public, anon, authenticated;
grant select, delete on public.call_peers to authenticated;

drop policy if exists "Read who is in a call I may open" on public.call_peers;
create policy "Read who is in a call I may open"
on public.call_peers for select to authenticated
using (public.can_use_realtime_topic(topic, false));

-- A device that leaves takes its id away, so nobody can send its old messages again.
drop policy if exists "Give up my own call id" on public.call_peers;
create policy "Give up my own call id"
on public.call_peers for delete to authenticated
using (profile_id = (select auth.uid()));

create or replace function public.claim_call_id(call_id uuid, call_topic text, call_key text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  caller uuid := auth.uid();
begin
  if caller is null then raise exception 'authentication required'; end if;
  if call_id is null or call_topic is null
    or call_topic !~ '^(room|voice-media:channel):'
    or public.can_use_realtime_topic(call_topic, true) is not true then
    raise exception 'call not found';
  end if;

  -- One at a time per member, or requests sent together would each miss the others in the count.
  perform pg_advisory_xact_lock(hashtextextended('call_peers:' || caller::text, 0));
  -- Left behind by an app that was closed in a call.
  delete from public.call_peers
  where profile_id = caller and created_at < now() - interval '1 day';
  if (
    select count(*) from public.call_peers
    where profile_id = caller and created_at > now() - interval '1 minute'
  ) >= 30 then
    raise exception 'too many calls';
  end if;

  insert into public.call_peers(id, topic, profile_id, public_key)
  values (call_id, call_topic, caller, call_key)
  on conflict (id) do nothing;

  -- Fine when my own request arrived twice; never another's id.
  if not exists (
    select 1 from public.call_peers p
    where p.id = call_id and p.topic = call_topic
      and p.profile_id = caller and p.public_key = call_key
  ) then
    raise exception 'call id is taken';
  end if;
end;
$$;

revoke all on function public.claim_call_id(uuid, text, text) from public, anon;
grant execute on function public.claim_call_id(uuid, text, text) to authenticated;
