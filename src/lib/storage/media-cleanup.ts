/**
 * Pure helpers for the weekly media cleanup (and the daily log cleanup).
 * Free of I/O so the age cutoff and the keep-list rules can be unit-tested.
 * The cron route (`src/app/api/cron/cleanup/route.ts`) does the Storage and
 * database calls.
 */

/** Buckets the weekly media cleanup covers. `avatars` is excluded: profile photos are referenced from profiles. */
export const CLEANUP_MEDIA_BUCKETS = [
  "chat-media",
  "flow-media",
  "automation-media",
] as const;
export type CleanupMediaBucket = (typeof CLEANUP_MEDIA_BUCKETS)[number];

/** Media older than this is deleted unless it is still referenced. */
export const MEDIA_RETENTION_DAYS = 15;

/** flow_run_events / automation_logs older than this are deleted (finished runs only). */
export const LOG_RETENTION_DAYS = 60;

const DAY_MS = 24 * 60 * 60 * 1000;

/** ISO timestamp `days` before `now`. Anything created strictly before it is past retention. */
export function retentionCutoff(now: Date, days: number): string {
  return new Date(now.getTime() - days * DAY_MS).toISOString();
}

/** Storage key used in the keep-list: `<bucket>/<object path>`. */
export function mediaKey(bucket: string, name: string): string {
  return `${bucket}/${name}`;
}

/**
 * True when a storage object is old enough to delete and nothing still
 * references it. Timestamps are compared as instants, so mixed formats
 * (offsets, Z) still compare correctly.
 */
export function isDeletable(
  object: { bucket: string; name: string; createdAt: string },
  keep: ReadonlySet<string>,
  cutoffIso: string,
): boolean {
  if (keep.has(mediaKey(object.bucket, object.name))) return false;
  return Date.parse(object.createdAt) < Date.parse(cutoffIso);
}

/**
 * Keys (`<bucket>/<path>`) of every media object that appears in `text`
 * (a JSON-encoded row, a URL, ...). Each path is returned as written and
 * percent-decoded, so either spelling blocks deletion.
 */
export function extractMediaKeys(text: string): string[] {
  const out = new Set<string>();
  const re = new RegExp(
    `(${CLEANUP_MEDIA_BUCKETS.join("|")})/([^\\s"'<>\\\\?#)]+)`,
    "g",
  );
  for (const m of text.matchAll(re)) {
    const bucket = m[1];
    const raw = m[2];
    out.add(mediaKey(bucket, raw));
    try {
      out.add(mediaKey(bucket, decodeURIComponent(raw)));
    } catch {
      // Malformed percent-encoding: the raw form is enough.
    }
  }
  return [...out];
}

/**
 * Keep-list: every media key referenced by the given serialized rows and by
 * the extra protected paths (for files referenced from code, not the database).
 */
export function buildKeepSet(
  serializedRows: string[],
  extraKeys: readonly string[] = [],
): Set<string> {
  const keep = new Set<string>(extraKeys);
  for (const text of serializedRows) {
    for (const key of extractMediaKeys(text)) keep.add(key);
  }
  return keep;
}
