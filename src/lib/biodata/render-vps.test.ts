import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isRenderConfigured,
  renderOnVps,
  RenderUnavailableError,
  type PurchaseBiodata,
} from "./backend";
import type { BiodataInfo } from "./render";
import { DEFAULT_TEMPLATE_KEY, templates } from "./templates";

const info: BiodataInfo = {
  biodataTitle: "Test",
  godName: "॥ श्री ॥",
  fields: { personal_details: { title: "P", fields: [{ id: "name", label: "Name" }] } },
  formData: { name: "Asha" },
};

function purchase(over: Partial<BiodataInfo> = {}, template = "fancy_04"): PurchaseBiodata {
  return { template, type: "image", biodataInfo: { ...info, ...over } };
}

// "AAAA" = 3 zero bytes; enough to prove base64 round-trips.
const FILE_B64 = "AAAA";

function renderReply(over: Record<string, unknown> = {}) {
  return new Response(
    JSON.stringify({ success: true, jpg: FILE_B64, pdf: FILE_B64, hadPhoto: true, ...over }),
    { status: 200 },
  );
}

describe("renderOnVps", () => {
  beforeEach(() => {
    process.env.BIODATA_RENDER_API_KEY = "secret-key";
    delete process.env.BIODATA_RENDER_URL;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.BIODATA_RENDER_API_KEY;
    delete process.env.BIODATA_RENDER_URL;
  });

  it("is not configured without a key, and refuses to run", async () => {
    delete process.env.BIODATA_RENDER_API_KEY;
    expect(isRenderConfigured()).toBe(false);
    await expect(renderOnVps(purchase(), "pdf")).rejects.toThrow(RenderUnavailableError);
  });

  it("posts to the renderer with the secret header and only the requested output", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => renderReply());
    vi.stubGlobal("fetch", fetchMock);

    const out = await renderOnVps(purchase(), "image");

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("https://service.lagnapatrikadesign.in/render-biodata");
    expect((init!.headers as Record<string, string>)["X-Render-Key"]).toBe("secret-key");
    const sent = JSON.parse(String(init!.body));
    expect(sent.outputs).toEqual(["jpg"]);
    expect(sent.template).toBe("fancy_04");
    expect(sent.biodataInfo.formData.name).toBe("Asha");
    expect(out.contentType).toBe("image/jpeg");
    expect(Array.from(out.bytes)).toEqual([0, 0, 0]);
  });

  it("asks for the pdf output and labels it as a pdf", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => renderReply());
    vi.stubGlobal("fetch", fetchMock);
    const out = await renderOnVps(purchase(), "pdf");
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]!.body)).outputs).toEqual(["pdf"]);
    expect(out.contentType).toBe("application/pdf");
  });

  it("uses BIODATA_RENDER_URL when set and trims a trailing slash", async () => {
    process.env.BIODATA_RENDER_URL = "https://render.example.com/";
    const fetchMock = vi.fn<typeof fetch>(async () => renderReply());
    vi.stubGlobal("fetch", fetchMock);
    await renderOnVps(purchase(), "pdf");
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://render.example.com/render-biodata");
  });

  it("falls back to the default template for an unknown stored id", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => renderReply());
    vi.stubGlobal("fetch", fetchMock);
    await renderOnVps(purchase({}, "no-such-template"), "pdf");
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]!.body)).template).toBe(templates[DEFAULT_TEMPLATE_KEY].id);
  });

  it("sends an inline data-URL photo once, as photoBase64, not inside biodataInfo", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => renderReply());
    vi.stubGlobal("fetch", fetchMock);
    await renderOnVps(purchase({ profilePicture: "data:image/jpeg;base64,QUJD" }), "pdf");
    const sent = JSON.parse(String(fetchMock.mock.calls[0][1]!.body));
    expect(sent.photoBase64).toBe("QUJD");
    expect(sent.biodataInfo.profilePicture).toBeUndefined();
  });

  it("leaves an http photo URL for the VPS to fetch", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => renderReply({ hadPhoto: true }));
    vi.stubGlobal("fetch", fetchMock);
    await renderOnVps(purchase({ profilePicture: "https://photos.example.com/a.jpg" }), "pdf");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(String(fetchMock.mock.calls[0][1]!.body));
    expect(sent.biodataInfo.profilePicture).toBe("https://photos.example.com/a.jpg");
    expect(sent.photoBase64).toBeUndefined();
  });

  it("downloads the photo itself and retries once when the VPS could not fetch it", async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/render-biodata")) {
        const body = JSON.parse(String(init!.body));
        return renderReply({ hadPhoto: Boolean(body.photoBase64) });
      }
      return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/jpeg" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    await renderOnVps(purchase({ profilePicture: "https://photos.example.com/a.jpg" }), "pdf");

    expect(calls.filter((u) => u.endsWith("/render-biodata"))).toHaveLength(2);
    const retry = JSON.parse(String(fetchMock.mock.calls.at(-1)![1]!.body));
    expect(retry.photoBase64).toBe("AQID");
  });

  it("still returns the file when the photo cannot be downloaded either", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) =>
      String(input).endsWith("/render-biodata") ? renderReply({ hadPhoto: false }) : new Response("nope", { status: 404 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const out = await renderOnVps(purchase({ profilePicture: "https://photos.example.com/a.jpg" }), "pdf");
    expect(out.bytes.length).toBe(3);
  });

  it("does not send a device-path photo and reports it as missing", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => renderReply({ hadPhoto: false }));
    vi.stubGlobal("fetch", fetchMock);
    const out = await renderOnVps(
      purchase({ profilePicture: "/data/user/0/com.ereader.biodatamaker/cache/p.jpg" }),
      "pdf",
    );
    const sent = JSON.parse(String(fetchMock.mock.calls[0][1]!.body));
    expect(sent.biodataInfo.profilePicture).toBeUndefined();
    expect(sent.photoBase64).toBeUndefined();
    expect(out.photoMissing).toBe(true);
  });

  it("reports photoMissing when a web photo cannot be fetched either", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) =>
      String(input).endsWith("/render-biodata") ? renderReply({ hadPhoto: false }) : new Response("nope", { status: 404 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const out = await renderOnVps(purchase({ profilePicture: "https://photos.example.com/a.jpg" }), "pdf");
    expect(out.photoMissing).toBe(true);
  });

  it("reports photoMissing=false when the photo was drawn", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => renderReply({ hadPhoto: true })));
    const out = await renderOnVps(purchase({ profilePicture: "https://photos.example.com/a.jpg" }), "pdf");
    expect(out.photoMissing).toBe(false);
  });

  it("surfaces the renderer's refusal as RenderUnavailableError with its status", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ success: false, message: "Unauthorized" }), { status: 401 })),
    );
    await expect(renderOnVps(purchase(), "pdf")).rejects.toMatchObject({
      name: "RenderUnavailableError",
      status: 401,
      message: "Unauthorized",
    });
  });

  it("treats a network failure as RenderUnavailableError", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("connect ECONNREFUSED"); }));
    await expect(renderOnVps(purchase(), "image")).rejects.toThrow(RenderUnavailableError);
  });

  it("rejects a reply that carries no file", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => renderReply({ jpg: undefined })));
    await expect(renderOnVps(purchase(), "image")).rejects.toThrow("no file");
  });
});
