-- Chat tables carried several permissive policies per action; Postgres runs every
-- one on every row (advisor multiple_permissive_policies). Each policy dropped here
-- is either identical to one that stays, or a looser legacy `public`-role copy
-- (null with_check) of a stricter `authenticated` policy that stays. Anon has no
-- auth.uid(), so the `public` copies never granted anon anything.

-- dm_members: same as dm_members_delete_self.
drop policy if exists dm_members_leave on public.dm_members;

-- dm_reads: same check as dm_reads_participant (is_dm_member).
drop policy if exists "dm reads select members" on public.dm_reads;

-- dm_rooms: same checks as dm_rooms_read_member / dm_rooms_update_member.
drop policy if exists "Users can view their own dm_rooms" on public.dm_rooms;
drop policy if exists "Users can update their own dm_rooms" on public.dm_rooms;

-- friendships: kept friendships_delete_participant and friendships_read_party.
drop policy if exists "Users can delete requests" on public.friendships;
drop policy if exists friendships_delete_party on public.friendships;
drop policy if exists "Users can see their own friendships" on public.friendships;
drop policy if exists friendships_select_participant on public.friendships;

-- message_attachments: same as attachments_write_message_owner.
drop policy if exists message_attachments_insert_message_owner on public.message_attachments;

-- message_reactions: kept message_reactions_delete_self.
drop policy if exists "Users can delete their own reactions" on public.message_reactions;
drop policy if exists reactions_delete_self on public.message_reactions;

-- profiles: kept profiles_insert_self and profiles_update_self (which also checks the new row).
drop policy if exists "Users can insert own profile" on public.profiles;
drop policy if exists "Users can insert their own profile" on public.profiles;
drop policy if exists "Users can update own profile" on public.profiles;
drop policy if exists "Users can update own profile." on public.profiles;

-- user_relationships: user_relationships_all_self covers every action and stops
-- self-blocks, which the legacy policy allowed; relationships_read_party stays
-- (the blocked side can see the block).
drop policy if exists "Users can manage their own blocks" on public.user_relationships;
drop policy if exists relationships_unblock_self on public.user_relationships;
drop policy if exists relationships_block_self on public.user_relationships;

-- user_settings: user_settings_all_self covers every action.
drop policy if exists "Users can manage their own settings" on public.user_settings;
drop policy if exists user_settings_delete_self on public.user_settings;
drop policy if exists user_settings_insert_self on public.user_settings;
drop policy if exists user_settings_read_self on public.user_settings;
drop policy if exists user_settings_update_self on public.user_settings;
