\set ON_ERROR_STOP on

begin;
create extension if not exists pgtap with schema extensions;
select extensions.plan(1);

-- Only the owner reads and writes device:<id>; user:<id> stays read-only.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-0000000001a0","role":"authenticated"}', true);
set local role authenticated;

do $$
declare
  mine constant text := '00000000-0000-0000-0000-0000000001a0';
  other constant text := '00000000-0000-0000-0000-0000000001b0';
begin
  if public.can_use_realtime_topic('device:' || mine, false) is not true
    or public.can_use_realtime_topic('device:' || mine, true) is not true then
    raise exception 'owner cannot use their device topic';
  end if;
  if public.can_use_realtime_topic('device:' || other, false)
    or public.can_use_realtime_topic('device:' || other, true) then
    raise exception 'another user can use a device topic';
  end if;
  if public.can_use_realtime_topic('device:' || mine || ':x', true)
    or public.can_use_realtime_topic('device:', true) then
    raise exception 'malformed device topic was accepted';
  end if;
  if public.can_use_realtime_topic('user:' || mine, false) is not true
    or public.can_use_realtime_topic('user:' || mine, true) then
    raise exception 'user topic access changed';
  end if;
end $$;

reset role;
set local role anon;

do $$
begin
  perform public.can_use_realtime_topic('device:00000000-0000-0000-0000-0000000001a0', true);
  raise exception 'anon could call can_use_realtime_topic';
exception when insufficient_privilege then
  null;
end $$;

reset role;
select extensions.pass('device topic assertions passed');
select * from extensions.finish();
rollback;
