/**
 * Pure helpers for the daily cleanup of the `chat-media` bucket and old
 * log rows. Kept free of I/O so the age cutoff and the keep-list rules can
 * be unit-tested. The cron route (`src/app/api/cron/cleanup/route.ts`) does
 * the actual Storage and database calls.
 */

export const CHAT_MEDIA_BUCKET = "chat-media";

/** Inbox media older than this is deleted. Meta keeps its own copy only for sending. */
export const CHAT_MEDIA_RETENTION_DAYS = 15;

/** flow_run_events / automation_logs older than this are deleted (finished runs only). */
export const LOG_RETENTION_DAYS = 60;

const DAY_MS = 24 * 60 * 60 * 1000;

/** ISO timestamp `days` before `now`. Anything created strictly before it is past retention. */
export function retentionCutoff(now: Date, days: number): string {
  return new Date(now.getTime() - days * DAY_MS).toISOString();
}

/**
 * True when a storage object is old enough to delete and nothing still
 * references it. `createdAt` is compared against the cutoff ISO string as a
 * timestamp (not as text), so mixed formats still compare correctly.
 */
export function isDeletable(
  object: { name: string; createdAt: string },
  keep: ReadonlySet<string>,
  cutoffIso: string,
): boolean {
  if (keep.has(object.name)) return false;
  return Date.parse(object.createdAt) < Date.parse(cutoffIso);
}

/**
 * Object paths in `chat-media` that appear anywhere in `text` (a JSON-encoded
 * row, a URL, ...). Matches `chat-media/<path>` and returns the path both as
 * written and percent-decoded, so either spelling blocks deletion.
 */
export function extractChatMediaPaths(text: string): string[] {
  const out = new Set<string>();
  const re = /chat-media\/([^\s"'<>\\?#)]+)/g;
  for (const m of text.matchAll(re)) {
    const raw = m[1];
    out.add(raw);
    try {
      out.add(decodeURIComponent(raw));
    } catch {
      // Malformed percent-encoding: the raw form is enough.
    }
  }
  return [...out];
}

/**
 * Keep-list: every chat-media path referenced by the given rows. Callers pass
 * the JSON-stringified rows of `message_templates`, `flow_nodes`,
 * `automation_steps` and `quick_replies`, so a reference in any column is
 * caught (header_media_url, node config, step config, media_url, ...).
 */
export function buildKeepSet(serializedRows: string[]): Set<string> {
  const keep = new Set<string>();
  for (const text of serializedRows) {
    for (const path of extractChatMediaPaths(text)) keep.add(path);
  }
  return keep;
}
