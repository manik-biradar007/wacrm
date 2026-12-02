import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import { isAuthorizedCronRequest } from "@/lib/cron-auth";
import {
  buildKeepSet,
  CLEANUP_MEDIA_BUCKETS,
  type CleanupMediaBucket,
  isDeletable,
  LOG_RETENTION_DAYS,
  MEDIA_RETENTION_DAYS,
  retentionCutoff,
} from "@/lib/storage/media-cleanup";
import { PROTECTED_MEDIA_KEYS } from "@/lib/storage/protected-media";

/**
 * Housekeeping, called by Supabase pg_cron + pg_net (see migrations 040 and 041).
 *
 *  scope=media (weekly): delete objects in CLEANUP_MEDIA_BUCKETS older than
 *    MEDIA_RETENTION_DAYS, through the Storage API so the bytes are freed.
 *    Anything referenced by a template, flow node, automation step or quick
 *    reply, or listed in PROTECTED_MEDIA_KEYS, is kept.
 *  scope=logs (daily): delete flow_run_events of finished runs, and automation_logs
 *    not tied to a pending execution, older than LOG_RETENTION_DAYS, in batches
 *    via SQL functions (migration 040).
 *  scope=all (default, manual runs): both.
 *
 * Each run is capped so one invocation stays well inside Worker limits. Any
 * backlog is cleared by later runs.
 */

const PAGE = 500;
const REMOVE_CHUNK = 100;
const MAX_FILES_PER_RUN = 5000;
const LOG_BATCH = 5000;
const MAX_LOG_ROWS_PER_RUN = 50_000;

/** Tables whose rows can reference a media object (template headers, flow media, step media, quick replies). */
const REFERENCING_TABLES = [
  "message_templates",
  "flow_nodes",
  "automation_steps",
  "quick_replies",
] as const;

type Scope = "media" | "logs" | "all";

type CleanupSummary = {
  scope: Scope;
  storage: {
    scanned: number;
    kept: number;
    deleted: number;
    bytesFreed: number;
    byBucket: Record<CleanupMediaBucket, { deleted: number; bytesFreed: number }>;
  };
  flowRunEvents: number;
  automationLogs: number;
  errors: string[];
};

export async function GET(request: Request) {
  return runCleanup(request);
}

export async function POST(request: Request) {
  return runCleanup(request);
}

function parseScope(request: Request): Scope | null {
  const raw = new URL(request.url).searchParams.get("scope") ?? "all";
  return raw === "media" || raw === "logs" || raw === "all" ? raw : null;
}

async function runCleanup(request: Request): Promise<Response> {
  if (!isAuthorizedCronRequest(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const scope = parseScope(request);
  if (!scope) {
    return NextResponse.json({ error: "scope must be media, logs or all" }, { status: 400 });
  }

  const admin = supabaseAdmin();
  const now = new Date();
  const summary: CleanupSummary = {
    scope,
    storage: {
      scanned: 0,
      kept: 0,
      deleted: 0,
      bytesFreed: 0,
      byBucket: Object.fromEntries(
        CLEANUP_MEDIA_BUCKETS.map((b) => [b, { deleted: 0, bytesFreed: 0 }]),
      ) as CleanupSummary["storage"]["byBucket"],
    },
    flowRunEvents: 0,
    automationLogs: 0,
    errors: [],
  };

  // ---- media ----
  if (scope === "media" || scope === "all") {
    try {
      const keep = await buildKeepList(admin);
      const cutoff = retentionCutoff(now, MEDIA_RETENTION_DAYS);
      for (const bucket of CLEANUP_MEDIA_BUCKETS) {
        if (summary.storage.scanned >= MAX_FILES_PER_RUN) break;
        await cleanBucket(admin, bucket, cutoff, keep, summary);
      }
    } catch (err) {
      summary.errors.push(`media: ${errorMessage(err)}`);
    }
  }

  // ---- logs ----
  if (scope === "logs" || scope === "all") {
    const logCutoff = retentionCutoff(now, LOG_RETENTION_DAYS);
    try {
      summary.flowRunEvents = await deleteInBatches(admin, "cleanup_flow_run_events", logCutoff);
    } catch (err) {
      summary.errors.push(`flow_run_events: ${errorMessage(err)}`);
    }
    try {
      summary.automationLogs = await deleteInBatches(admin, "cleanup_automation_logs", logCutoff);
    } catch (err) {
      summary.errors.push(`automation_logs: ${errorMessage(err)}`);
    }
  }

  const ok = summary.errors.length === 0;
  return NextResponse.json({ ok, ranAt: now.toISOString(), ...summary }, { status: ok ? 200 : 500 });
}

type Admin = ReturnType<typeof supabaseAdmin>;

/** Build the set of media keys that must never be deleted. */
async function buildKeepList(admin: Admin): Promise<Set<string>> {
  const serialized: string[] = [];
  for (const table of REFERENCING_TABLES) {
    for (let from = 0; ; from += 1000) {
      const { data, error } = await admin.from(table).select("*").range(from, from + 999);
      if (error) throw new Error(`reading ${table}: ${error.message}`);
      if (!data || data.length === 0) break;
      for (const row of data) serialized.push(JSON.stringify(row));
      if (data.length < 1000) break;
    }
  }
  return buildKeepSet(serialized, PROTECTED_MEDIA_KEYS);
}

/**
 * Walk `storage.objects` for one bucket in name order (keyset pages via the
 * `media_cleanup_candidates` SQL function), delete the old unreferenced ones
 * through the Storage API, and tally what was freed.
 */
async function cleanBucket(
  admin: Admin,
  bucket: CleanupMediaBucket,
  cutoff: string,
  keep: Set<string>,
  summary: CleanupSummary,
): Promise<void> {
  let after = "";
  while (summary.storage.scanned < MAX_FILES_PER_RUN) {
    const { data, error } = await admin.rpc("media_cleanup_candidates", {
      p_bucket: bucket,
      p_cutoff: cutoff,
      p_after: after,
      p_limit: PAGE,
    });
    if (error) throw new Error(`listing ${bucket}: ${error.message}`);
    const page = (data ?? []) as { name: string; size: number; created_at: string }[];
    if (page.length === 0) break;

    summary.storage.scanned += page.length;
    after = page[page.length - 1].name;

    const deletable: { name: string; size: number }[] = [];
    for (const obj of page) {
      if (isDeletable({ bucket, name: obj.name, createdAt: obj.created_at }, keep, cutoff)) {
        deletable.push({ name: obj.name, size: Number(obj.size) || 0 });
      } else {
        summary.storage.kept++;
      }
    }

    for (let i = 0; i < deletable.length; i += REMOVE_CHUNK) {
      const chunk = deletable.slice(i, i + REMOVE_CHUNK);
      const { data: removed, error: removeErr } = await admin.storage
        .from(bucket)
        .remove(chunk.map((c) => c.name));
      if (removeErr) throw new Error(`removing from ${bucket}: ${removeErr.message}`);
      const removedNames = new Set((removed ?? []).map((r) => r.name));
      for (const c of chunk) {
        if (removedNames.has(c.name)) {
          summary.storage.deleted++;
          summary.storage.bytesFreed += c.size;
          summary.storage.byBucket[bucket].deleted++;
          summary.storage.byBucket[bucket].bytesFreed += c.size;
        }
      }
    }

    if (page.length < PAGE) break;
  }
}

/** Repeatedly call a batch-delete SQL function until it reports nothing left or the per-run cap is hit. */
async function deleteInBatches(
  admin: Admin,
  fn: "cleanup_flow_run_events" | "cleanup_automation_logs",
  cutoff: string,
): Promise<number> {
  let total = 0;
  while (total < MAX_LOG_ROWS_PER_RUN) {
    const { data, error } = await admin.rpc(fn, { p_cutoff: cutoff, p_batch: LOG_BATCH });
    if (error) throw new Error(error.message);
    const n = Number(data) || 0;
    total += n;
    if (n < LOG_BATCH) break;
  }
  return total;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
