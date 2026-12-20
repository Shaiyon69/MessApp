\set ON_ERROR_STOP on

-- a is friends with b, c and e; b is not friends with c; c has blocked b; s is a stranger.
-- e does not accept messages.
begin;
create extension if not exists pgtap with schema extensions;
select extensions.plan(1);
set local session_replication_role = replica;

insert into public.profiles (id, username, unique_tag, terms_version, terms_accepted_at) values
  ('00000000-0000-0000-0000-0000000003a0', 'grp-a', 'grp-a#0001', '2026-07-12', now()),
  ('00000000-0000-0000-0000-0000000003b0', 'grp-b', 'grp-b#0002', '2026-07-12', now()),
  ('00000000-0000-0000-0000-0000000003c0', 'grp-c', 'grp-c#0003', '2026-07-12', now()),
  ('00000000-0000-0000-0000-0000000003e0', 'grp-e', 'grp-e#0005', '2026-07-12', now()),
  ('00000000-0000-0000-0000-0000000003f0', 'grp-s', 'grp-s#0006', '2026-07-12', now());
update public.profiles set allow_dms = false where id = '00000000-0000-0000-0000-0000000003e0';
insert into public.friendships (sender_id, receiver_id, status) values
  ('00000000-0000-0000-0000-0000000003a0', '00000000-0000-0000-0000-0000000003b0', 'accepted'),
  ('00000000-0000-0000-0000-0000000003c0', '00000000-0000-0000-0000-0000000003a0', 'accepted'),
  ('00000000-0000-0000-0000-0000000003a0', '00000000-0000-0000-0000-0000000003e0', 'accepted');
insert into public.user_relationships (blocker_id, blocked_id) values
  ('00000000-0000-0000-0000-0000000003c0', '00000000-0000-0000-0000-0000000003b0');
insert into public.chat_devices (profile_id, id, public, name, approved) values
  ('00000000-0000-0000-0000-0000000003a0', 'd0000000-0000-0000-0000-0000000003a1', '{}', 'PC', true),
  ('00000000-0000-0000-0000-0000000003b0', 'd0000000-0000-0000-0000-0000000003b1', '{}', 'PC', true);
insert into public.dm_rooms (id) values ('10000000-0000-0000-0000-0000000003ab');
insert into public.dm_members (dm_room_id, profile_id) values
  ('10000000-0000-0000-0000-0000000003ab', '00000000-0000-0000-0000-0000000003a0'),
  ('10000000-0000-0000-0000-0000000003ab', '00000000-0000-0000-0000-0000000003b0');

set local session_replication_role = origin;

create function pg_temp.act_as(who text) returns void language sql as $$
  select set_config('request.jwt.claims',
    format('{"sub":"00000000-0000-0000-0000-0000000003%s","role":"authenticated"}', who), true);
$$;
create function pg_temp.u(who text) returns uuid language sql as $$
  select ('00000000-0000-0000-0000-0000000003' || who || '0')::uuid;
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
create temp table g (room uuid);
grant all on g to authenticated;

set local role authenticated;

do $$
declare room uuid; small uuid;
begin
  -- Nobody joins a room by inserting a row any more, DM or group. Hosted has no INSERT grant
  -- (permission denied), a fresh stack has the grant but no policy (RLS): either refuses.
  perform pg_temp.act_as('f0');
  perform pg_temp.refused($q$insert into public.dm_members (dm_room_id, profile_id)
    values ('10000000-0000-0000-0000-0000000003ab', pg_temp.u('f'))$q$, 'dm_members');
  perform pg_temp.act_as('a0');
  perform pg_temp.refused($q$insert into public.dm_members (dm_room_id, profile_id)
    values ('10000000-0000-0000-0000-0000000003ab', pg_temp.u('c'))$q$, 'dm_members');

  -- Only friends who accept messages.
  perform pg_temp.refused(format('select public.chat_create_group(%L, array[%L]::uuid[])', 'g', pg_temp.u('f')), 'only add friends');
  perform pg_temp.refused(format('select public.chat_create_group(%L, array[%L]::uuid[])', 'g', pg_temp.u('e')), 'not accepting');
  perform pg_temp.refused($q$select public.chat_create_group('g', '{}')$q$, 'at least one');

  room := public.chat_create_group('Squad', array[pg_temp.u('b')]);
  insert into g values (room);
  if (select role from public.dm_members where dm_room_id = room and profile_id = pg_temp.u('a')) <> 'admin' then
    raise exception 'creator is not admin';
  end if;

  -- b is a member but not an admin: cannot add, remove or rename.
  perform pg_temp.act_as('b0');
  perform pg_temp.refused(format('select public.chat_add_members(%L, array[%L]::uuid[])', room, pg_temp.u('c')), 'only group admins');
  perform pg_temp.refused(format('select public.chat_remove_member(%L, %L)', room, pg_temp.u('a')), 'only group admins');
  perform pg_temp.refused(format('update public.dm_rooms set name = %L where id = %L', 'x', room), 'only group admins');
  perform pg_temp.refused(format('update public.dm_rooms set is_group = false where id = %L', room), 'cannot change');
  update public.dm_rooms set wallpaper = 'w' where id = room;

  -- c blocked b, yet a may add c and the group keeps working, also for b.
  perform pg_temp.act_as('a0');
  perform public.chat_add_members(room, array[pg_temp.u('c')]);
  perform pg_temp.act_as('b0');
  perform public.chat_send_group(room, '20000000-0000-0000-0000-000000000301',
    'd0000000-0000-0000-0000-0000000003b1', 'sess', 'cipher', true);
  perform public.chat_send(room, '20000000-0000-0000-0000-000000000302',
    'd0000000-0000-0000-0000-0000000003b1', '{}', '[]');
  perform pg_temp.refused(format($q$select public.chat_send_group(%L, gen_random_uuid(),
    'd0000000-0000-0000-0000-0000000003a1', 's', 'c', false)$q$, room), 'unknown sending device');
  perform pg_temp.refused($q$select public.chat_send_group('10000000-0000-0000-0000-0000000003ab', gen_random_uuid(),
    'd0000000-0000-0000-0000-0000000003b1', 's', 'c', false)$q$, 'not a member of this group');
  perform pg_temp.act_as('c0');
  if (select count(*) from public.chat_group_messages where dm_room_id = room) <> 1 then
    raise exception 'member cannot read the group ciphertext';
  end if;
  perform pg_temp.act_as('f0');
  if exists (select 1 from public.chat_group_messages where dm_room_id = room) then
    raise exception 'stranger read the group ciphertext';
  end if;

  -- Backups: own rows only, and only while a member.
  perform pg_temp.act_as('b0');
  insert into public.chat_group_session_backup (profile_id, dm_room_id, session_id, owner_device, body)
  values (pg_temp.u('b'), room, 'sess', 'd0000000-0000-0000-0000-0000000003b1', 'sealed');
  perform pg_temp.refused(format($q$insert into public.chat_group_session_backup (profile_id, dm_room_id, session_id, owner_device, body)
    values (%L, %L, 's', gen_random_uuid(), 'x')$q$, pg_temp.u('a'), room), 'row-level security');

  -- Removal, then the admin leaves: the oldest member left becomes admin.
  perform pg_temp.act_as('a0');
  perform public.chat_remove_member(room, pg_temp.u('b'));
  delete from public.dm_members where dm_room_id = room and profile_id = pg_temp.u('a');
  perform pg_temp.act_as('c0');
  if not public.is_group_admin(room) then raise exception 'no admin left'; end if;
  -- One transaction, one now(): compare the kinds, not their order.
  if (select array_agg(system ->> 'kind' order by system ->> 'kind') from public.messages
      where dm_room_id = room and system is not null) <> array['added', 'created', 'left', 'removed'] then
    raise exception 'wrong system lines: %', (select array_agg(system) from public.messages where dm_room_id = room);
  end if;

  -- A group down to two people, or one, is not a DM.
  perform pg_temp.act_as('a0');
  small := public.chat_create_group('two', array[pg_temp.u('c')]);
  if (public.create_or_get_dm(pg_temp.u('c'))).id = small then raise exception 'group opened as a DM'; end if;
  perform pg_temp.act_as('c0');
  if (public.create_or_get_dm(pg_temp.u('c'))).id = room then raise exception 'group opened as own notes'; end if;

  -- The last one out deletes the group.
  delete from public.dm_members where dm_room_id = room and profile_id = pg_temp.u('c');
end $$;

reset role;
do $$
begin
  if exists (select 1 from public.dm_rooms where id = (select room from g)) then
    raise exception 'empty group kept';
  end if;
end $$;

-- The apps embed profiles from dm_members, which PostgREST refuses with two foreign keys.
do $$
begin
  if (select count(*) from pg_constraint where contype = 'f'
      and conrelid = 'public.dm_members'::regclass and confrelid = 'public.profiles'::regclass) <> 1 then
    raise exception 'dm_members must have one foreign key to profiles';
  end if;
end $$;

-- Deleting an account that made a group, and that is in it, goes through and keeps the group.
set local role authenticated;
select pg_temp.act_as('a0');
update g set room = public.chat_create_group('kept', array[pg_temp.u('b'), pg_temp.u('c')]);
reset role;
select set_config('request.jwt.claims', '', true);
delete from public.profiles where id = pg_temp.u('a');
do $$
begin
  if not exists (select 1 from public.dm_rooms where id = (select room from g)) then
    raise exception 'group went with its creator';
  end if;
  if (select count(*) from public.dm_members where dm_room_id = (select room from g) and role = 'admin') <> 1 then
    raise exception 'no admin after the creator''s account was deleted';
  end if;
end $$;

set local role anon;
select pg_temp.refused('select 1 from public.chat_group_messages', 'permission denied');
select pg_temp.refused($q$select public.chat_create_group('g', '{}')$q$, 'permission denied');

reset role;
select extensions.pass('chat group assertions passed');
select * from extensions.finish();
rollback;
