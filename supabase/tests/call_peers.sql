\set ON_ERROR_STOP on

-- a and b share a direct chat; s is a stranger.
begin;
create extension if not exists pgtap with schema extensions;
select extensions.plan(1);
set local session_replication_role = replica;

insert into public.profiles (id, username, unique_tag, terms_version, terms_accepted_at) values
  ('00000000-0000-0000-0000-0000000004a0', 'cpr-a', 'cpr-a#0001', '2026-07-12', now()),
  ('00000000-0000-0000-0000-0000000004b0', 'cpr-b', 'cpr-b#0002', '2026-07-12', now()),
  ('00000000-0000-0000-0000-0000000004f0', 'cpr-s', 'cpr-s#0003', '2026-07-12', now());
insert into public.dm_rooms (id) values ('10000000-0000-0000-0000-0000000004ab');
insert into public.dm_members (dm_room_id, profile_id) values
  ('10000000-0000-0000-0000-0000000004ab', '00000000-0000-0000-0000-0000000004a0'),
  ('10000000-0000-0000-0000-0000000004ab', '00000000-0000-0000-0000-0000000004b0');

set local session_replication_role = origin;

create function pg_temp.act_as(who text) returns void language sql as $$
  select set_config('request.jwt.claims',
    format('{"sub":"00000000-0000-0000-0000-0000000004%s","role":"authenticated"}', who), true);
$$;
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

do $$
declare
  room constant text := 'room:10000000-0000-0000-0000-0000000004ab';
  one constant uuid := 'c0000000-0000-0000-0000-000000000001';
  key_a constant text := repeat('A', 124);
  key_b constant text := repeat('B', 124);
  n int;
begin
  perform pg_temp.act_as('a0');
  perform public.claim_call_id(one, room, key_a);
  -- The answer was lost and the app asks again.
  perform public.claim_call_id(one, room, key_a);
  perform pg_temp.refused(format('select public.claim_call_id(%L, %L, %L)', one, room, key_b), 'taken');
  perform pg_temp.refused(format('select public.claim_call_id(gen_random_uuid(), %L, %L)',
    'user:00000000-0000-0000-0000-0000000004a0', key_a), 'call not found');
  perform pg_temp.refused(format(
    'insert into public.call_peers(id, topic, profile_id, public_key) values (gen_random_uuid(), %L, %L, %L)',
    room, '00000000-0000-0000-0000-0000000004b0', key_a), 'permission denied');
  perform pg_temp.refused('update public.call_peers set public_key = public_key', 'permission denied');

  -- The other member reads whose it is, and can neither take nor delete it.
  perform pg_temp.act_as('b0');
  select count(*) into n from public.call_peers
  where id = one and profile_id = '00000000-0000-0000-0000-0000000004a0' and public_key = key_a;
  if n <> 1 then raise exception 'a member cannot check a peer'; end if;
  perform pg_temp.refused(format('select public.claim_call_id(%L, %L, %L)', one, room, key_a), 'taken');
  delete from public.call_peers where id = one;
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'deleted another member''s call id'; end if;

  perform pg_temp.act_as('f0');
  select count(*) into n from public.call_peers;
  if n <> 0 then raise exception 'a stranger reads call peers'; end if;
  perform pg_temp.refused(format('select public.claim_call_id(gen_random_uuid(), %L, %L)', room, key_a), 'call not found');

  perform pg_temp.act_as('a0');
  delete from public.call_peers where id = one;
  get diagnostics n = row_count;
  if n <> 1 then raise exception 'cannot give up my own call id'; end if;
end $$;

reset role;
set local role anon;
do $$
begin
  perform pg_temp.refused('select public.claim_call_id(gen_random_uuid(), ''room:x'', ''x'')', 'permission denied');
  perform pg_temp.refused('select * from public.call_peers', 'permission denied');
end $$;

reset role;
select extensions.pass('call peers assertions passed');
select * from extensions.finish();
rollback;
