import { afterEach, expect, it, vi } from "vitest";
import type { paths } from "./schema";
import {
  api,
  configureAPI,
  RequestError,
  setDiagnosticReporter,
} from "./index";

afterEach(() => {
  configureAPI("");
  setDiagnosticReporter();
  vi.unstubAllGlobals();
});

it("sends UTF-16 paragraph anchors through the generated annotation contract", async () => {
  type Mark =
    paths["/api/documents/{id}/annotations"]["post"]["requestBody"]["content"]["application/json"];
  const location = {
    type: "pdf",
    page: 1,
    sourceAnchors: [
      {
        blockId: "p1",
        source: "📖",
        page: 1,
        bounds: { x: 0, y: 0, width: 1, height: 1 },
        start: 1,
        end: 3,
        text: "读📖书",
      },
    ],
  } satisfies Mark["location"];
  const mark: Mark = {
    kind: "highlight",
    location,
    note: "",
    quote: "📖",
    color: "#ffffff",
  };
  const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json(mark),
  );
  vi.stubGlobal("fetch", fetch);
  await api.annotate("doc/1", mark);
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe("/api/documents/doc%2F1/annotations");
  const [anchor] = JSON.parse(String(init.body)).location.sourceAnchors;
  expect(anchor.text.slice(anchor.start, anchor.end)).toBe(anchor.source);
});

it.each([200, 403])(
  "authenticates a document list and reports one request for %s",
  async (status) => {
    const report = vi.fn();
    setDiagnosticReporter(report);
    configureAPI("private");
    const fetch = vi.fn(async () =>
      Response.json(
        status === 200 ? [] : { error: "denied", code: "unauthorized" },
        { status, headers: { "X-NeoRead-Request-ID": "request1" } },
      ),
    );
    vi.stubGlobal("fetch", fetch);
    if (status === 200) expect(await api.documents()).toEqual([]);
    else {
      const failure = await api.documents().catch((e) => e);
      expect(failure).toBeInstanceOf(RequestError);
      expect(failure).toMatchObject({
        status,
        code: "unauthorized",
        message: "denied",
      });
    }
    expect(fetch).toHaveBeenCalledWith(
      "/api/documents",
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({ Authorization: "Bearer private" }),
      }),
    );
    expect(report.mock.calls.map(([e]) => e.event)).toEqual([
      "api.start",
      "api.finish",
    ]);
    expect(report.mock.calls[1][0]).toMatchObject({
      status,
      requestId: "request1",
      durationMs: expect.any(Number),
    });
    expect(JSON.stringify(report.mock.calls)).not.toContain("private");
  },
);
it("propagates cancellation and records a single cancelled request", async () => {
  const report = vi.fn();
  setDiagnosticReporter(report);
  const controller = new AbortController();
  vi.stubGlobal(
    "fetch",
    async (_url: string, { signal }: RequestInit) =>
      new Promise((_, reject) =>
        signal!.addEventListener("abort", () => reject(signal!.reason)),
      ),
  );
  const pending = api.documents(controller.signal);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(report.mock.calls.map(([e]) => e.event)).toEqual([
    "api.start",
    "api.cancelled",
  ]);
});

it.each(["translation", "annotation"] as const)(
  "reports rejected %s frames without logging the payload",
  async (kind) => {
    const report = vi.fn();
    setDiagnosticReporter(report);
    const event = kind === "translation" ? "snapshot" : "revision";
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response("event: " + event + "\ndata: private-invalid-json\n\n", {
          headers: {
            "Content-Type": "text/event-stream",
            "X-NeoRead-Request-ID": "request2",
          },
        }),
    );
    const subscribe =
      kind === "translation" ? api.translationStream : api.annotationStream;
    await expect(
      subscribe("doc", new AbortController().signal, vi.fn()),
    ).rejects.toThrow("事件格式无效");
    expect(report.mock.calls.at(-1)?.[0]).toMatchObject({
      event: kind + ".stream_rejected",
      requestId: "request2",
      detail: "protocol",
    });
    expect(JSON.stringify(report.mock.calls)).not.toContain(
      "private-invalid-json",
    );
  },
);
