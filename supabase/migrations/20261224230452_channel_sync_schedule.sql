-- Automatic store sync: every 5 minutes pg_cron asks channel-sync to bring in new store orders and send changed stock,
-- for each switched-over store whose owner left automatic sync on (docs/inventory/04-channel-sync.md).
--
-- Needs the project's address in Vault first (not a secret; the same entry the gmail-sync schedule uses):
--   select vault.create_secret('https://<project-ref>.supabase.co', 'project_url');
-- The secret that lets the schedule call channel-sync is made here, inside the database, and never leaves it except in
-- the scheduled request.

create extension if not exists pg_cron;
create extension if not exists pg_net;

do $$
begin
  if not exists (select 1 from vault.decrypted_secrets where name = 'project_url') then
    raise exception 'Create the project_url Vault secret before applying this migration (see the comment at the top).';
  end if;
  if not exists (select 1 from vault.secrets where name = 'channel_sync_cron_secret') then
    perform vault.create_secret(
      replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
      'channel_sync_cron_secret',
      'Lets the pg_cron schedule call the channel-sync function');
  end if;
end $$;

/* ---------- per store ---------- */

alter table public.sales_channels
  -- The owner's switch: on, the schedule syncs this store every 5 minutes; off, only the app's own pushes and Sync now.
  add column if not exists auto_sync boolean not null default true,
  add column if not exists stock_synced_at timestamptz,
  -- Why the last sync failed (shown on the Store sync page); cleared by the next one that works.
  add column if not exists stock_error text check (stock_error is null or length(stock_error) <= 300);

/* ---------- the schedule's credential ---------- */

-- True when p_secret is the schedule's secret. Only channel-sync (service role) may ask.
create or replace function public.channel_sync_cron_ok(p_secret text) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(length(p_secret) >= 32, false) and exists (
    select 1 from vault.decrypted_secrets where name = 'channel_sync_cron_secret' and decrypted_secret = p_secret);
$$;
revoke all on function public.channel_sync_cron_ok(text) from public, anon, authenticated;
grant execute on function public.channel_sync_cron_ok(text) to service_role;

/* ---------- the schedule ---------- */

select cron.unschedule('channel-sync')
where exists (select 1 from cron.job where jobname = 'channel-sync');

-- Calls the function only while some store is switched over with automatic sync on, so an idle account costs nothing.
select cron.schedule(
  'channel-sync',
  '*/5 * * * *',
  $$
  select net.http_post(
    url     := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url') || '/functions/v1/channel-sync',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'channel_sync_cron_secret')
    ),
    body    := '{"action":"cron"}'::jsonb,
    timeout_milliseconds := 150000
  )
  where exists (select 1 from public.sales_channels where stock_sync <> 'off' and auto_sync);
  $$
);
