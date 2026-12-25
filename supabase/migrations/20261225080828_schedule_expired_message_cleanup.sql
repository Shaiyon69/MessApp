-- Nothing ran delete_expired_messages(), so expired messages stayed in the database,
-- hidden by row level security. This deletes them for good, every hour.
create extension if not exists pg_cron;

-- The same name replaces the job, so running this again is fine.
select cron.schedule(
  'delete-expired-messages',
  '7 * * * *',
  'select public.delete_expired_messages()'
);
