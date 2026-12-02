-- ============================================================
-- Migration 040 — daily housekeeping (chat-media + log retention)
--
-- The cleanup logic lives in the app: POST /api/cron/cleanup (src/app/api/cron/cleanup).
-- This migration only:
--   1. adds SQL helpers the route calls through supabase-js .rpc();
--   2. schedules a daily pg_cron job that calls the route through pg_net.
--
-- The shared secret is NOT in this file. Create it once in the SQL editor
-- (Supabase Vault), using the same value as the Worker secret CRON_SECRET:
--
--     select vault.create_secret('<CRON_SECRET value>', 'cleanup_cron_secret');
--
-- Until that secret exists the job still runs, but the route answers 401.
-- ============================================================

create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;

-- ------------------------------------------------------------
-- Candidate listing for chat-media. Read-only over storage.objects, keyset
-- paged by name so the route can skip kept files without re-reading them.
-- Storage deletion itself goes through the Storage API (never a plain DELETE
-- on storage.objects, which would leave the bytes in the bucket).
-- ------------------------------------------------------------
create or replace function public.chat_media_cleanup_candidates(
  p_cutoff timestamptz,
  p_after text,
  p_limit integer
)
returns table (name text, size bigint, created_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  select o.name,
         coalesce((o.metadata ->> 'size')::bigint, 0) as size,
         o.created_at
  from storage.objects o
  where o.bucket_id = 'chat-media'
    and o.created_at < p_cutoff
    and o.name > p_after
  order by o.name
  limit p_limit;
$$;

revoke all on function public.chat_media_cleanup_candidates(timestamptz, text, integer) from public, anon, authenticated;
grant execute on function public.chat_media_cleanup_candidates(timestamptz, text, integer) to service_role;

-- ------------------------------------------------------------
-- flow_run_events of FINISHED runs only (completed, handed_off, timed_out, failed).
-- Active and paused_by_agent runs keep their history.
-- ------------------------------------------------------------
create or replace function public.cleanup_flow_run_events(
  p_cutoff timestamptz,
  p_batch integer default 5000
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  n integer;
begin
  with doomed as (
    select e.id
    from public.flow_run_events e
    join public.flow_runs r on r.id = e.flow_run_id
    where e.created_at < p_cutoff
      and r.status in ('completed', 'handed_off', 'timed_out', 'failed')
    limit p_batch
  )
  delete from public.flow_run_events e
  using doomed d
  where e.id = d.id;
  get diagnostics n = row_count;
  return n;
end;
$$;

revoke all on function public.cleanup_flow_run_events(timestamptz, integer) from public, anon, authenticated;
grant execute on function public.cleanup_flow_run_events(timestamptz, integer) to service_role;

-- ------------------------------------------------------------
-- automation_logs older than the cutoff, skipping any log that a pending or
-- running execution still points at. Deleting a log cascades to its
-- automation_pending_executions rows (ON DELETE CASCADE), so those must be
-- finished first.
-- ------------------------------------------------------------
create or replace function public.cleanup_automation_logs(
  p_cutoff timestamptz,
  p_batch integer default 5000
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  n integer;
begin
  with doomed as (
    select l.id
    from public.automation_logs l
    where l.created_at < p_cutoff
      and not exists (
        select 1
        from public.automation_pending_executions p
        where p.log_id = l.id
          and p.status in ('pending', 'running')
      )
    limit p_batch
  )
  delete from public.automation_logs l
  using doomed d
  where l.id = d.id;
  get diagnostics n = row_count;
  return n;
end;
$$;

revoke all on function public.cleanup_automation_logs(timestamptz, integer) from public, anon, authenticated;
grant execute on function public.cleanup_automation_logs(timestamptz, integer) to service_role;

-- ------------------------------------------------------------
-- Schedule: 21:30 UTC = 03:00 IST, every day. Idempotent: an existing job
-- with the same name is replaced.
-- ------------------------------------------------------------
do $$
begin
  if exists (select 1 from cron.job where jobname = 'cleanup-daily') then
    perform cron.unschedule('cleanup-daily');
  end if;

  perform cron.schedule(
    'cleanup-daily',
    '30 21 * * *',
    $job$
      select net.http_post(
        url := 'https://support.lagnapatrikadesign.in/api/cron/cleanup',
        headers := jsonb_build_object(
          'Authorization',
          'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'cleanup_cron_secret')
        ),
        body := '{}'::jsonb,
        timeout_milliseconds := 60000
      );
    $job$
  );
end;
$$;
