import { describe, expect, it } from "vitest";
import {
  buildKeepSet,
  CLEANUP_MEDIA_BUCKETS,
  extractMediaKeys,
  isDeletable,
  LOG_RETENTION_DAYS,
  MEDIA_RETENTION_DAYS,
  retentionCutoff,
} from "./media-cleanup";
import { PROTECTED_MEDIA_KEYS } from "./protected-media";

const URL_BASE = "https://abc.supabase.co/storage/v1/object/public";

describe("retentionCutoff", () => {
  it("is exactly N days before now", () => {
    const now = new Date("2026-12-07T21:30:00.000Z");
    expect(retentionCutoff(now, MEDIA_RETENTION_DAYS)).toBe(
      "2026-11-22T21:30:00.000Z",
    );
    expect(retentionCutoff(now, LOG_RETENTION_DAYS)).toBe(
      "2026-10-08T21:30:00.000Z",
    );
  });
});

describe("isDeletable", () => {
  const cutoff = "2026-11-22T21:30:00.000Z";
  const none = new Set<string>();

  it("deletes media created strictly before the cutoff", () => {
    expect(
      isDeletable(
        { bucket: "chat-media", name: "account-a/1-x.jpg", createdAt: "2026-11-20T10:00:00Z" },
        none,
        cutoff,
      ),
    ).toBe(true);
  });

  it("keeps media created exactly at the cutoff or later", () => {
    expect(
      isDeletable(
        { bucket: "chat-media", name: "a", createdAt: "2026-11-22T21:30:00.000Z" },
        none,
        cutoff,
      ),
    ).toBe(false);
    expect(
      isDeletable(
        { bucket: "chat-media", name: "b", createdAt: "2026-12-01T00:00:00Z" },
        none,
        cutoff,
      ),
    ).toBe(false);
  });

  it("compares instants, so an offset timestamp equal to the cutoff is not old", () => {
    // 2026-11-23T03:00+05:30 is 2026-11-22T21:30Z.
    expect(
      isDeletable(
        { bucket: "chat-media", name: "c", createdAt: "2026-11-23T03:00:00+05:30" },
        none,
        cutoff,
      ),
    ).toBe(false);
  });

  it("never deletes a key on the keep-list, however old", () => {
    const keep = new Set(["flow-media/account-1/old.jpg"]);
    expect(
      isDeletable(
        { bucket: "flow-media", name: "account-1/old.jpg", createdAt: "2020-01-01T00:00:00Z" },
        keep,
        cutoff,
      ),
    ).toBe(false);
  });

  it("keys by bucket, so the same path in another bucket is still deletable", () => {
    const keep = new Set(["flow-media/account-1/x.jpg"]);
    expect(
      isDeletable(
        { bucket: "automation-media", name: "account-1/x.jpg", createdAt: "2020-01-01T00:00:00Z" },
        keep,
        cutoff,
      ),
    ).toBe(true);
  });
});

describe("extractMediaKeys", () => {
  it("pulls bucket and path out of a public URL", () => {
    expect(extractMediaKeys(`${URL_BASE}/chat-media/account-1/1700-photo.jpg`)).toEqual([
      "chat-media/account-1/1700-photo.jpg",
    ]);
  });

  it("covers every cleanup bucket", () => {
    const text = [
      `${URL_BASE}/flow-media/account-1/g.jpg`,
      `${URL_BASE}/automation-media/account-1/s.png`,
    ].join(" ");
    expect(extractMediaKeys(text)).toEqual([
      "flow-media/account-1/g.jpg",
      "automation-media/account-1/s.png",
    ]);
  });

  it("returns both raw and percent-decoded forms", () => {
    const keys = extractMediaKeys(`${URL_BASE}/chat-media/account-1/1700%20my%20file.pdf`);
    expect(keys).toContain("chat-media/account-1/1700%20my%20file.pdf");
    expect(keys).toContain("chat-media/account-1/1700 my file.pdf");
  });

  it("ignores buckets outside the cleanup set (avatars)", () => {
    expect(extractMediaKeys(`${URL_BASE}/avatars/u1/a.png`)).toEqual([]);
  });

  it("stops at JSON string boundaries inside a serialized row", () => {
    const row = JSON.stringify({ header_media_url: `${URL_BASE}/chat-media/account-1/t.png`, other: "x" });
    expect(extractMediaKeys(row)).toEqual(["chat-media/account-1/t.png"]);
  });

  it("tolerates malformed percent-encoding", () => {
    expect(extractMediaKeys("https://x/chat-media/account-1/bad%E0%A4%A.jpg")).toEqual([
      "chat-media/account-1/bad%E0%A4%A.jpg",
    ]);
  });
});

describe("buildKeepSet", () => {
  it("collects references from every serialized row", () => {
    const keep = buildKeepSet([
      JSON.stringify({ header_media_url: `${URL_BASE}/chat-media/account-1/tpl.png` }),
      JSON.stringify({ config: { media: "flow-media/account-2/node.jpg" } }),
      JSON.stringify({ media_url: null }),
    ]);
    expect(keep.has("chat-media/account-1/tpl.png")).toBe(true);
    expect(keep.has("flow-media/account-2/node.jpg")).toBe(true);
    expect(keep.size).toBe(2);
  });

  it("adds the protected order-found image even when no row references it", () => {
    const keep = buildKeepSet(['{"a":1}'], PROTECTED_MEDIA_KEYS);
    expect(keep.has("flow-media/account-4167268b-0207-4912-87ac-23c9cf476371/support-page-guide.jpg")).toBe(true);
  });

  it("is empty when nothing references media", () => {
    expect(buildKeepSet(['{"a":1}', "[]"]).size).toBe(0);
  });
});

describe("cleanup scope", () => {
  it("covers chat, flow and automation media but not avatars", () => {
    expect([...CLEANUP_MEDIA_BUCKETS]).toEqual(["chat-media", "flow-media", "automation-media"]);
  });
});
