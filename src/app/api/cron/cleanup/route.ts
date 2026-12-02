import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import { isAuthorizedCronRequest } from "@/lib/cron-auth";
import {
  buildKeepSet,
  CHAT_MEDIA_BUCKET,
  CHAT_MEDIA_RETENTION_DAYS,
  isDeletable,
  LOG_RETENTION_DAYS,
  retentionCutoff,
} from "@/lib/storage/chat-media-cleanup";

/**
 * Daily housekeeping, called by Supabase pg_cron + pg_net (see migration 040).
 *
 *  1. Delete `chat-media` objects older than CHAT_MEDIA_RETENTION_DAYS. Goes
 *     through the Storage API so the bytes are freed. Anything still referenced
 *     by a template, flow node, automation step or quick reply is kept.
 *  2. Delete `flow_run_events` of finished runs, and `automation_logs` not tied
 *     to a pending execution, when older than LOG_RETENTION_DAYS. In batches,
 *     via SQL functions from migration 040.
 *
 * Each run is capped so one invocation stays well inside Worker limits. Any
 * backlog is cleared by later daily runs.
 */

const PAGE = 500;
const REMOVE_CHUNK = 100;
const MAX_FILES_PER_RUN = 5000;
const LOG_BATCH = 5000;
const MAX_LOG_ROWS_PER_RUN = 50_000;

/** Tables whose rows can reference a chat-media object (template headers, flow media, step media, quick replies). */
const REFERENCING_TABLES = [
  "message_templates",
  "flow_nodes",
  "automation_steps",
  "quick_replies",
] as const;

type CleanupSummary = {
  storage: { scanned: number; kept: number; deleted: number; bytesFreed: number };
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

async function runCleanup(request: Request): Promise<Response> {
  if (!isAuthorizedCronRequest(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const admin = supabaseAdmin();
  const now = new Date();
  const summary: CleanupSummary = {
    storage: { scanned: 0, kept: 0, deleted: 0, bytesFreed: 0 },
    flowRunEvents: 0,
    automationLogs: 0,
    errors: [],
  };

  // ---- 1. chat-media ----
  try {
    const keep = await buildKeepList(admin);
    const cutoff = retentionCutoff(now, CHAT_MEDIA_RETENTION_DAYS);
    await cleanChatMedia(admin, cutoff, keep, summary);
  } catch (err) {
    summary.errors.push(`chat-media: ${errorMessage(err)}`);
  }

  // ---- 2. logs ----
  const logCutoff = retentionCutoff(now, LOG_RETENTION_DAYS);
  try {
    summary.flowRunEvents = await deleteInBatches(
      admin,
      "cleanup_flow_run_events",
      logCutoff,
    );
  } catch (err) {
    summary.errors.push(`flow_run_events: ${errorMessage(err)}`);
  }
  try {
    summary.automationLogs = await deleteInBatches(
      admin,
      "cleanup_automation_logs",
      logCutoff,
    );
  } catch (err) {
    summary.errors.push(`automation_logs: ${errorMessage(err)}`);
  }

  const status = summary.errors.length > 0 ? 500 : 200;
  return NextResponse.json({ ok: status === 200, ranAt: now.toISOString(), ...summary }, { status });
}

type Admin = ReturnType<typeof supabaseAdmin>;

/** Build the set of chat-media paths that must never be deleted. */
async function buildKeepList(admin: Admin): Promise<Set<string>> {
  const serialized: string[] = [];
  for (const table of REFERENCING_TABLES) {
    for (let from = 0; ; from += 1000) {
      const { data, error } = await admin
        .from(table)
        .select("*")
        .range(from, from + 999);
      if (error) throw new Error(`reading ${table}: ${error.message}`);
      if (!data || data.length === 0) break;
      for (const row of data) serialized.push(JSON.stringify(row));
      if (data.length < 1000) break;
    }
  }
  return buildKeepSet(serialized);
}

/**
 * Walk `storage.objects` for chat-media in name order (keyset pages via the
 * `chat_media_cleanup_candidates` SQL function), delete the old unreferenced
 * ones through the Storage API, and tally what was freed.
 */
async function cleanChatMedia(
  admin: Admin,
  cutoff: string,
  keep: Set<string>,
  summary: CleanupSummary,
): Promise<void> {
  let after = "";
  while (summary.storage.scanned < MAX_FILES_PER_RUN) {
    const { data, error } = await admin.rpc("chat_media_cleanup_candidates", {
      p_cutoff: cutoff,
      p_after: after,
      p_limit: PAGE,
    });
    if (error) throw new Error(`listing candidates: ${error.message}`);
    const page = (data ?? []) as { name: string; size: number; created_at: string }[];
    if (page.length === 0) break;

    summary.storage.scanned += page.length;
    after = page[page.length - 1].name;

    const deletable: { name: string; size: number }[] = [];
    for (const obj of page) {
      if (isDeletable({ name: obj.name, createdAt: obj.created_at }, keep, cutoff)) {
        deletable.push({ name: obj.name, size: Number(obj.size) || 0 });
      } else {
        summary.storage.kept++;
      }
    }

    for (let i = 0; i < deletable.length; i += REMOVE_CHUNK) {
      const chunk = deletable.slice(i, i + REMOVE_CHUNK);
      const { data: removed, error: removeErr } = await admin.storage
        .from(CHAT_MEDIA_BUCKET)
        .remove(chunk.map((c) => c.name));
      if (removeErr) throw new Error(`removing files: ${removeErr.message}`);
      const removedNames = new Set((removed ?? []).map((r) => r.name));
      for (const c of chunk) {
        if (removedNames.has(c.name)) {
          summary.storage.deleted++;
          summary.storage.bytesFreed += c.size;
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
    const { data, error } = await admin.rpc(fn, {
      p_cutoff: cutoff,
      p_batch: LOG_BATCH,
    });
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
