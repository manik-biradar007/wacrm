/**
 * Server-side access to the biodata backend the reference biodata site
 * uses — the AWS API that holds each purchase's `biodata_info` (keyed by
 * payment id), and the PHP `docx-convert` service that turns it into a
 * Word file. Ported from truebiodata `src/services/biodataService.ts`
 * (`getBiodata`, `generateWord`) and `src/config/payment.ts`.
 *
 * Server-only: called from the `/api/orders/biodata*` route handlers so
 * the browser never talks to either backend directly.
 */

import { getDefaultTemplateId, getTemplateById } from "./templates";
import type { BiodataInfo } from "./render";

// Same defaults the reference site ships with. Overridable per deployment.
const BIODATA_BACKEND_URL = (
  process.env.BIODATA_BACKEND_URL || "https://api.marriagebiodata.site"
).replace(/\/$/, "");
const DOCX_CONVERT_URL =
  process.env.BIODATA_DOCX_API_URL || "https://service.lagnapatrikadesign.in/docx-convert";

const BACKEND_TIMEOUT_MS = 15_000;
const DOCX_TIMEOUT_MS = 30_000;

/**
 * Reads and validates the `paymentId` query param. Payment ids are
 * `pay_…`-style tokens; anything outside a conservative charset is rejected
 * before it is forwarded to the backend.
 */
export function parsePaymentId(raw: unknown): string | null {
  const value = typeof raw === "string" ? raw.trim() : "";
  return /^[A-Za-z0-9_-]{3,100}$/.test(value) ? value : null;
}

/** Reads the `paymentId` query param, validated by {@link parsePaymentId}. */
export function readPaymentId(request: Request): string | null {
  return parsePaymentId(new URL(request.url).searchParams.get("paymentId"));
}

/** A purchase's biodata as the reference backend returns it. */
export interface PurchaseBiodata {
  template: string;
  type: string | null;
  biodataInfo: BiodataInfo;
}

/** Abortable fetch with a hard timeout. Throws on network failure or timeout. */
async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Looks up a purchase's biodata by payment id. Returns null when the
 * backend has no such purchase (or its record is empty). Throws when the
 * backend itself is unreachable, so the caller can report a 502.
 */
export async function fetchPurchaseBiodata(paymentId: string): Promise<PurchaseBiodata | null> {
  const res = await fetchWithTimeout(
    `${BIODATA_BACKEND_URL}/biodata?paymentId=${encodeURIComponent(paymentId)}`,
    { method: "GET" },
    BACKEND_TIMEOUT_MS,
  );
  const data = (await res.json().catch(() => ({}))) as {
    success?: boolean;
    biodataInfo?: BiodataInfo;
    template?: string;
    type?: string;
  };
  if (!res.ok || !data.success || !data.biodataInfo || !data.biodataInfo.fields) {
    return null;
  }

  const biodataInfo: BiodataInfo = { ...data.biodataInfo };
  // The backend stores photos as root-relative paths for some records
  // (the reference's /support page makes the same fix-up) — resolve them
  // so the browser can load them directly.
  if (typeof biodataInfo.profilePicture === "string" && biodataInfo.profilePicture.startsWith("/images/")) {
    biodataInfo.profilePicture = `${BIODATA_BACKEND_URL}${biodataInfo.profilePicture}`;
  }

  return {
    template: data.template || getDefaultTemplateId(),
    type: data.type ?? null,
    biodataInfo,
  };
}

const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

/**
 * Fetches a purchase's profile photo server-side, so the browser never has
 * to load it cross-origin (photo hosts often send no CORS headers, which
 * made the photo silently disappear and blocked canvas export). Returns null
 * when the purchase has no http(s) photo or the fetch fails.
 */
export async function fetchProfilePhoto(
  paymentId: string,
): Promise<{ bytes: ArrayBuffer; contentType: string } | null> {
  const purchase = await fetchPurchaseBiodata(paymentId);
  const photo = purchase?.biodataInfo.profilePicture;
  if (typeof photo !== "string" || !/^https?:\/\//.test(photo)) return null;

  const res = await fetchWithTimeout(photo, { method: "GET" }, BACKEND_TIMEOUT_MS);
  const contentType = res.headers.get("content-type")?.split(";")[0] ?? "";
  if (!res.ok || !contentType.startsWith("image/")) return null;

  const bytes = await res.arrayBuffer();
  if (bytes.byteLength > MAX_PHOTO_BYTES) return null;
  return { bytes, contentType };
}

/** Largest god-icon data URL accepted for conversion (the icons are a few KB). */
const MAX_ICON_DATA_URL_CHARS = 2_000_000;
const ICON_DATA_URL = /^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]+$/;

/**
 * Builds the body the docx converter expects — the stored biodata plus the
 * resolved template id and the god icon as a base64 data URL. Mirrors the
 * reference's `previewData` in its Word download handler.
 *
 * The icon is supplied by the browser (it fetches the icon from its own
 * origin, exactly as the reference does) rather than fetched here, because
 * this server cannot reliably fetch its own static assets. Returns null when
 * the supplied icon is not a usable image data URL.
 */
export function buildWordPayload(
  purchase: PurchaseBiodata,
  selectedGodIcon: string,
): Record<string, unknown> | null {
  if (
    selectedGodIcon.length > MAX_ICON_DATA_URL_CHARS ||
    !ICON_DATA_URL.test(selectedGodIcon)
  ) {
    return null;
  }

  const templateId = getTemplateById(purchase.template)?.id ?? getDefaultTemplateId();

  return {
    ...purchase.biodataInfo,
    template: templateId,
    selectedGodIcon,
  };
}

// ── VPS renderer (JPG + PDF) ────────────────────────────────────────────────
// The PHP app on the VPS draws the finished biodata (POST /render-biodata) so
// the file customers get is made on the server, not in an agent's browser.
// Auth is a shared secret header; the key never reaches the browser.

export type RenderFormat = "image" | "pdf";

const RENDER_TIMEOUT_MS = 40_000; // the VPS queues up to 25 s for a free slot, then renders in 1–3 s
const RENDER_PHOTO_MAX_BYTES = 5 * 1024 * 1024; // the renderer ignores larger photos
// 8 MB is the VPS body cap; leave room for the JSON around a base64 photo.
const RENDER_PHOTO_MAX_BASE64_CHARS = 6_800_000;

/** Thrown when the renderer is not set up here (no URL/key) or the VPS refuses/fails. Callers can fall back. */
export class RenderUnavailableError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "RenderUnavailableError";
  }
}

function renderConfig(): { url: string; key: string } | null {
  const key = process.env.BIODATA_RENDER_API_KEY?.trim();
  if (!key) return null;
  const base = (process.env.BIODATA_RENDER_URL || "https://service.lagnapatrikadesign.in").replace(/\/$/, "");
  return { url: `${base}/render-biodata`, key };
}

export function isRenderConfigured(): boolean {
  return renderConfig() !== null;
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

interface RenderReply {
  success?: boolean;
  jpg?: string;
  pdf?: string;
  hadPhoto?: boolean;
  message?: string;
}

async function callRenderer(
  cfg: { url: string; key: string },
  body: Record<string, unknown>,
): Promise<RenderReply> {
  let res: Response;
  try {
    res = await fetchWithTimeout(
      cfg.url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Render-Key": cfg.key },
        body: JSON.stringify(body),
      },
      RENDER_TIMEOUT_MS,
    );
  } catch (err) {
    throw new RenderUnavailableError(err instanceof Error ? err.message : "render request failed");
  }
  const data = (await res.json().catch(() => ({}))) as RenderReply;
  if (!res.ok || !data.success) {
    throw new RenderUnavailableError(data.message || `renderer responded ${res.status}`, res.status);
  }
  return data;
}

/** Downloads the profile photo ourselves, for when the VPS could not fetch it. */
async function fetchPhotoBase64(url: string): Promise<string | null> {
  try {
    const res = await fetchWithTimeout(url, { method: "GET" }, BACKEND_TIMEOUT_MS);
    const type = res.headers.get("content-type")?.split(";")[0] ?? "";
    if (!res.ok || !type.startsWith("image/")) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    return bytes.byteLength > 0 && bytes.byteLength <= RENDER_PHOTO_MAX_BYTES ? bytesToBase64(bytes) : null;
  } catch {
    return null;
  }
}

/**
 * Renders a purchase on the VPS and returns the finished file. Always one A4
 * page. Throws {@link RenderUnavailableError} when the renderer is not
 * configured or fails, so the caller can fall back to another path.
 *
 * Photos: an inline data URL is sent as `photoBase64`; an http(s) URL is
 * fetched by the VPS. If the VPS could not get the photo (it only fetches
 * public hosts), we download it here and retry once, so a customer's file is
 * never silently sent without their photo.
 */
export async function renderOnVps(
  purchase: PurchaseBiodata,
  format: RenderFormat,
): Promise<{ bytes: Uint8Array; contentType: string; photoMissing: boolean }> {
  const cfg = renderConfig();
  if (!cfg) throw new RenderUnavailableError("renderer not configured");

  const info: Record<string, unknown> = { ...purchase.biodataInfo };
  const photo = typeof info.profilePicture === "string" ? info.profilePicture : "";
  const request: Record<string, unknown> = {
    biodataInfo: info,
    template: getTemplateById(purchase.template)?.id ?? getDefaultTemplateId(),
    outputs: [format === "image" ? "jpg" : "pdf"],
  };

  // Photos the server cannot reach are not sent (the VPS would silently draw
  // the page without one). A device path such as /data/user/... from the
  // mobile app is one of these.
  let photoMissing = false;

  if (photo.startsWith("data:")) {
    // Sent once, as photoBase64 — not twice inside biodataInfo as well.
    delete info.profilePicture;
    const b64 = photo.slice(photo.indexOf(",") + 1);
    if (b64.length > 0 && b64.length <= RENDER_PHOTO_MAX_BASE64_CHARS) request.photoBase64 = b64;
    else photoMissing = true;
  } else if (photo && !/^https?:\/\//.test(photo)) {
    delete info.profilePicture;
    photoMissing = true;
  }

  let data = await callRenderer(cfg, request);

  if (/^https?:\/\//.test(photo) && data.hadPhoto === false) {
    const b64 = await fetchPhotoBase64(photo);
    if (b64) data = await callRenderer(cfg, { ...request, photoBase64: b64 });
    else photoMissing = true;
  }

  const b64 = format === "image" ? data.jpg : data.pdf;
  if (!b64) throw new RenderUnavailableError("renderer returned no file");
  return {
    bytes: base64ToBytes(b64),
    contentType: format === "image" ? "image/jpeg" : "application/pdf",
    photoMissing: photoMissing || (photo !== "" && data.hadPhoto === false),
  };
}

/** Sends a built payload to the docx converter and returns its response (a .docx body on success). */
export async function convertToWord(payload: Record<string, unknown>): Promise<Response> {
  return fetchWithTimeout(
    DOCX_CONVERT_URL,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    DOCX_TIMEOUT_MS,
  );
}
