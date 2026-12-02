-- ============================================================
-- Migration 041 — weekly media cleanup, daily log cleanup
--
-- Replaces the single daily 'cleanup-daily' job (migration 040) with:
--   * cleanup-logs-daily   (every day, 21:30 UTC)     -> /api/cron/cleanup?scope=logs
--   * cleanup-media-weekly (Sundays, 21:30 UTC = Monday 03:00 IST) -> /api/cron/cleanup?scope=media
--
-- Media objects are deleted through the Storage API by the route. This
-- migration only adds the listing helper and the schedules.
-- The shared secret stays in Vault ('cleanup_cron_secret'), not in this file.
-- ============================================================

-- ------------------------------------------------------------
-- Candidate listing for one media bucket. Read-only over storage.objects,
-- keyset paged by name. Only the buckets the cleanup covers are accepted.
-- ------------------------------------------------------------
create or replace function public.media_cleanup_candidates(
  p_bucket text,
  p_cutoff timestamptz,
  p_after text,
  p_limit integer
)
returns table (name text, size bigint, created_at timestamptz)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_bucket not in ('chat-media', 'flow-media', 'automation-media') then
    raise exception 'bucket % is not covered by the media cleanup', p_bucket;
  end if;

  return query
    select o.name,
           coalesce((o.metadata ->> 'size')::bigint, 0) as size,
           o.created_at
    from storage.objects o
    where o.bucket_id = p_bucket
      and o.created_at < p_cutoff
      and o.name > p_after
    order by o.name
    limit p_limit;
end;
$$;

revoke all on function public.media_cleanup_candidates(text, timestamptz, text, integer) from public, anon, authenticated;
grant execute on function public.media_cleanup_candidates(text, timestamptz, text, integer) to service_role;

-- The chat-only helper from migration 040 is superseded by the function above.
drop function if exists public.chat_media_cleanup_candidates(timestamptz, text, integer);

-- ------------------------------------------------------------
-- Schedules. Idempotent: existing jobs with these names are replaced, and the
-- old daily job is removed.
-- ------------------------------------------------------------
do $$
declare
  v_name text;
  secret_lookup constant text := $s$(select decrypted_secret from vault.decrypted_secrets where name = 'cleanup_cron_secret')$s$;
begin
  foreach v_name in array array['cleanup-daily', 'cleanup-logs-daily', 'cleanup-media-weekly'] loop
    if exists (select 1 from cron.job j where j.jobname = v_name) then
      perform cron.unschedule(v_name);
    end if;
  end loop;

  perform cron.schedule(
    'cleanup-logs-daily',
    '30 21 * * *',
    format($job$
      select net.http_post(
        url := 'https://support.lagnapatrikadesign.in/api/cron/cleanup?scope=logs',
        headers := jsonb_build_object('Authorization', 'Bearer ' || %s),
        body := '{}'::jsonb,
        timeout_milliseconds := 60000
      );
    $job$, secret_lookup)
  );

  perform cron.schedule(
    'cleanup-media-weekly',
    '30 21 * * 0',
    format($job$
      select net.http_post(
        url := 'https://support.lagnapatrikadesign.in/api/cron/cleanup?scope=media',
        headers := jsonb_build_object('Authorization', 'Bearer ' || %s),
        body := '{}'::jsonb,
        timeout_milliseconds := 120000
      );
    $job$, secret_lookup)
  );
end;
$$;
