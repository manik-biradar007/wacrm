import { describe, expect, it } from "vitest";
import {
  buildKeepSet,
  CHAT_MEDIA_RETENTION_DAYS,
  extractChatMediaPaths,
  isDeletable,
  LOG_RETENTION_DAYS,
  retentionCutoff,
} from "./chat-media-cleanup";

describe("retentionCutoff", () => {
  it("is exactly N days before now", () => {
    const now = new Date("2026-12-02T05:54:00.000Z");
    expect(retentionCutoff(now, CHAT_MEDIA_RETENTION_DAYS)).toBe(
      "2026-11-17T05:54:00.000Z",
    );
    expect(retentionCutoff(now, LOG_RETENTION_DAYS)).toBe(
      "2026-10-03T05:54:00.000Z",
    );
  });
});

describe("isDeletable", () => {
  const cutoff = "2026-11-17T05:54:00.000Z";
  const none = new Set<string>();

  it("deletes objects created strictly before the cutoff", () => {
    expect(
      isDeletable(
        { name: "account-a/1-x.jpg", createdAt: "2026-11-16T10:00:00Z" },
        none,
        cutoff,
      ),
    ).toBe(true);
  });

  it("keeps objects created exactly at the cutoff or later", () => {
    expect(
      isDeletable(
        { name: "account-a/2-x.jpg", createdAt: "2026-11-17T05:54:00.000Z" },
        none,
        cutoff,
      ),
    ).toBe(false);
    expect(
      isDeletable(
        { name: "account-a/3-x.jpg", createdAt: "2026-12-01T00:00:00Z" },
        none,
        cutoff,
      ),
    ).toBe(false);
  });

  it("compares timestamps, not strings, across formats", () => {
    // Same instant written with an offset: must not be treated as older.
    expect(
      isDeletable(
        { name: "n", createdAt: "2026-11-17T11:24:00+05:30" },
        none,
        cutoff,
      ),
    ).toBe(false);
  });

  it("never deletes a path on the keep-list, however old", () => {
    const keep = new Set(["account-a/old.jpg"]);
    expect(
      isDeletable(
        { name: "account-a/old.jpg", createdAt: "2020-01-01T00:00:00Z" },
        keep,
        cutoff,
      ),
    ).toBe(false);
  });
});

describe("extractChatMediaPaths", () => {
  it("pulls the object path out of a public storage URL", () => {
    const url =
      "https://abc.supabase.co/storage/v1/object/public/chat-media/account-1/1700-photo.jpg";
    expect(extractChatMediaPaths(url)).toEqual(["account-1/1700-photo.jpg"]);
  });

  it("returns both raw and percent-decoded forms", () => {
    const url =
      "https://abc.supabase.co/storage/v1/object/public/chat-media/account-1/1700%20my%20file.pdf";
    const paths = extractChatMediaPaths(url);
    expect(paths).toContain("account-1/1700%20my%20file.pdf");
    expect(paths).toContain("account-1/1700 my file.pdf");
  });

  it("ignores other buckets", () => {
    const url =
      "https://abc.supabase.co/storage/v1/object/public/flow-media/account-1/x.jpg";
    expect(extractChatMediaPaths(url)).toEqual([]);
  });

  it("stops at JSON string boundaries inside a serialized row", () => {
    const row = JSON.stringify({
      header_media_url:
        "https://abc.supabase.co/storage/v1/object/public/chat-media/account-1/t.png",
      other: "no media here",
    });
    expect(extractChatMediaPaths(row)).toEqual(["account-1/t.png"]);
  });

  it("tolerates malformed percent-encoding", () => {
    const url = "https://x/chat-media/account-1/bad%E0%A4%A.jpg";
    expect(extractChatMediaPaths(url)).toEqual(["account-1/bad%E0%A4%A.jpg"]);
  });
});

describe("buildKeepSet", () => {
  it("collects references from every serialized table row", () => {
    const keep = buildKeepSet([
      JSON.stringify({
        header_media_url:
          "https://abc.supabase.co/storage/v1/object/public/chat-media/account-1/tpl.png",
      }),
      JSON.stringify({ config: { media: "chat-media/account-2/node.jpg" } }),
      JSON.stringify({ media_url: null }),
    ]);
    expect(keep.has("account-1/tpl.png")).toBe(true);
    expect(keep.has("account-2/node.jpg")).toBe(true);
    expect(keep.size).toBe(2);
  });

  it("is empty when nothing references chat-media", () => {
    expect(buildKeepSet(['{"a":1}', "[]"]).size).toBe(0);
  });
});
