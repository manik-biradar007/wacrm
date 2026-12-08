import { NextResponse } from "next/server";
import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from "@/lib/rate-limit";
import {
  fetchPurchaseBiodata,
  isRenderConfigured,
  parsePaymentId,
  renderOnVps,
  RenderUnavailableError,
  type RenderFormat,
} from "@/lib/biodata/backend";

// Makes the customer's finished biodata file (JPG or A4 PDF, always one page)
// on the VPS renderer instead of in the agent's browser. The VPS secret stays
// on this server.
//
// Status codes the preview relies on:
//   200 – the file
//   501 – renderer not set up here, or the biodata is 2-page (the VPS only
//         draws one page): the browser should use its own canvas instead
//   502 – the VPS failed or is busy: the browser may fall back
export async function POST(request: Request) {
  try {
    const { userId } = await requireRole("agent");

    const limit = checkRateLimit(`orders-biodata:${userId}`, RATE_LIMITS.orderBiodata);
    if (!limit.success) {
      return rateLimitResponse(limit);
    }

    const body = (await request.json().catch(() => null)) as
      | { paymentId?: unknown; format?: unknown }
      | null;
    const paymentId = parsePaymentId(body?.paymentId);
    const format: RenderFormat | null =
      body?.format === "image" || body?.format === "pdf" ? body.format : null;
    if (!paymentId || !format) {
      return NextResponse.json(
        { error: "A valid paymentId and format (image | pdf) are required." },
        { status: 400 },
      );
    }

    if (!isRenderConfigured()) {
      return NextResponse.json({ error: "The server renderer is not configured.", fallback: true }, { status: 501 });
    }

    let purchase;
    try {
      purchase = await fetchPurchaseBiodata(paymentId);
    } catch (err) {
      console.error("[order-biodata] backend request failed:", err instanceof Error ? err.message : err);
      return NextResponse.json({ error: "The biodata service is unavailable." }, { status: 502 });
    }
    if (!purchase) {
      return NextResponse.json({ error: "No biodata found for this payment ID." }, { status: 404 });
    }

    // The VPS renderer draws a single page. Never hand a customer a 2-page
    // biodata with page 2 missing: let the browser render those.
    if (purchase.biodataInfo.pageMode === "2page") {
      return NextResponse.json({ error: "Two-page biodata is rendered in the browser.", fallback: true }, { status: 501 });
    }

    try {
      const file = await renderOnVps(purchase, format);
      const ext = format === "image" ? "jpg" : "pdf";
      return new Response(file.bytes as BodyInit, {
        status: 200,
        headers: {
          "Content-Type": file.contentType,
          "Content-Disposition": `attachment; filename="biodata-${paymentId}.${ext}"`,
          "Cache-Control": "no-store",
          // Lets the preview warn the agent before a photo-less file is sent.
          "X-Biodata-Photo-Missing": file.photoMissing ? "1" : "0",
          "Access-Control-Expose-Headers": "X-Biodata-Photo-Missing",
        },
      });
    } catch (err) {
      if (err instanceof RenderUnavailableError && err.message === "renderer not configured") {
        return NextResponse.json({ error: "The server renderer is not configured.", fallback: true }, { status: 501 });
      }
      console.error("[order-biodata] VPS render failed:", err instanceof Error ? err.message : err);
      return NextResponse.json({ error: "Couldn't generate the file on the server.", fallback: true }, { status: 502 });
    }
  } catch (error) {
    console.error("Error in order biodata render POST:", error);
    return toErrorResponse(error);
  }
}
