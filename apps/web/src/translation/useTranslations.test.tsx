// @vitest-environment jsdom
import { recognizedText } from "../block-content";
import { act, memo } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { api } from "@neoread/api";
import { TranslationStore, useTranslations } from "./useTranslations";
vi.mock("@neoread/api", () => ({ api: { translationStream: vi.fn() } }));
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
it("does not drive annotation refresh from chapter snapshots or translation events", async () => {
  let receive!: Parameters<typeof api.translationStream>[2];
  vi.mocked(api.translationStream).mockImplementation(
    async (_id, signal, callback) => {
      receive = callback;
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    },
  );
  const changed = vi.fn();
  window.addEventListener("neoread:annotations-changed", changed);
  function Fixture() {
    useTranslations("doc");
    return null;
  }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<Fixture />));
    const data = {
      blockId: "p1-b1",
      sourceHash: "hash",
      status: "complete" as const,
      sentences: [],
    };
    await act(async () => receive({ event: "snapshot", data: [data] }));
    expect(changed).not.toHaveBeenCalled();
    await act(async () => receive({ event: "translation", data }));
    expect(changed).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    window.removeEventListener("neoread:annotations-changed", changed);
  }
});

it("replaces the subscription and drops old translations when the layout revision changes", async () => {
  const receivers: Parameters<typeof api.translationStream>[2][] = [];
  const signals: AbortSignal[] = [];
  vi.mocked(api.translationStream).mockReset();
  vi.mocked(api.translationStream).mockImplementation(
    async (_id, signal, callback) => {
      receivers.push(callback);
      signals.push(signal);
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    },
  );
  let seen: string[] = [];
  function Fixture({ revision }: { revision: string }) {
    seen = useTranslations("doc", true, revision).translations.map(
      (t) => `${t.blockId}:${t.status}`,
    );
    return null;
  }
  const block = (status: "complete" | "pending") => ({
    blockId: "p1-b1",
    sourceHash: status,
    status,
    sentences: [],
  });
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<Fixture revision="old" />));
    await act(async () =>
      receivers[0]({ event: "snapshot", data: [block("complete")] }),
    );
    expect(seen).toEqual(["p1-b1:complete"]);
    await act(async () => root.render(<Fixture revision="new" />));
    expect(seen).toEqual([]);
    expect(signals).toHaveLength(2);
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);
    await act(async () =>
      receivers[0]({ event: "translation", data: block("complete") }),
    );
    expect(seen).toEqual([]);
    await act(async () =>
      receivers[1]({ event: "snapshot", data: [block("pending")] }),
    );
    expect(seen).toEqual(["p1-b1:pending"]);
  } finally {
    await act(async () => root.unmount());
  }
});

it("updates only streamed slots across a large snapshot", () => {
  const store = new TranslationStore();
  const rows = Array.from({ length: 15000 }, (_, i) => ({
    blockId: String(i),
    sourceHash: "h",
    status: "pending" as const,
    sentences: [],
  }));
  store.apply(rows);
  const original = store.translations;
  store.apply([{ ...rows[42], status: "complete" }]);
  expect(store.translations).toBe(original);
  expect(original[41]).toBe(rows[41]);
  expect(store.changed).toEqual(["42"]);
  expect(store.counts).toEqual({ pending: 14999, complete: 1 });
  const recognized = {
    ...rows[43],
    ocrText: String.raw`Let \(x^2\) be positive.`,
  };
  store.apply([recognized]);
  expect(store.changed).toEqual(["43"]);
  expect(store.translations).toBe(original);
  expect(original[42].status).toBe("complete");
  expect(original[44]).toBe(rows[44]);
  expect(recognizedText(store.byId.get("43"))).toBe(recognized.ocrText);
});

it("publishes one latest-value batch and drops pending work when the document changes", async () => {
  const streams: Parameters<typeof api.translationStream>[2][] = [];
  vi.mocked(api.translationStream)
    .mockReset()
    .mockImplementation(async (_id, signal, onEvent) => {
      streams.push(onEvent);
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    });
  const renders = vi.fn();
  function App({ id }: { id: string }) {
    const { translations } = useTranslations(id);
    renders(translations.map((row) => row.sourceHash));
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const send = (index: number, id: string, hash: string) =>
    streams[index]({
      event: "translation",
      data: {
        blockId: id,
        status: "complete",
        sentences: [],
        sourceHash: hash,
      },
    });
  vi.useFakeTimers();
  try {
    await act(async () => root.render(<App id="one" />));
    renders.mockClear();
    await act(async () => {
      for (let i = 0; i < 500; i++) send(0, "a", String(i));
      send(0, "b", "B");
      vi.advanceTimersToNextFrame();
    });
    expect(renders.mock.calls).toEqual([[["499", "B"]]]);
    await act(async () => {
      send(0, "a", "discard");
      send(0, "c", "discard");
      root.render(<App id="two" />);
    });
    await act(async () => {
      send(0, "a", "late");
      send(1, "a", "new");
      vi.advanceTimersToNextFrame();
    });
    expect(renders).toHaveBeenLastCalledWith(["new"]);
    expect(renders.mock.calls.flat(2)).not.toContain("discard");
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
});

it("publishes OCR-only SSE updates to one memoized row without replacing the store", async () => {
  let receive!: Parameters<typeof api.translationStream>[2];
  vi.mocked(api.translationStream).mockImplementation(
    async (_, signal, next) => {
      receive = next;
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    },
  );
  const rendered = vi.fn();
  const Row = memo(
    ({ row }: { row: TranslationStore["translations"][number] }) => {
      rendered(row.blockId);
      return <div>{recognizedText(row)}</div>;
    },
  );
  function Reader() {
    const { translations } = useTranslations("ocr");
    return translations.map((row) => <Row key={row.blockId} row={row} />);
  }
  const host = document.createElement("div");
  const root = createRoot(host);
  const row = {
    blockId: "a",
    sourceHash: "h",
    status: "pending" as const,
    sentences: [],
  };
  vi.useFakeTimers();
  try {
    await act(async () => root.render(<Reader />));
    await act(async () =>
      receive({ event: "snapshot", data: [row, { ...row, blockId: "b" }] }),
    );
    const sibling = host.lastChild;
    rendered.mockClear();
    const data = { ...row, ocrText: "recognized" };
    await act(async () => {
      receive({ event: "translation", data });
      vi.advanceTimersToNextFrame();
    });
    expect(rendered.mock.calls).toEqual([["a"]]);
    expect(host.textContent).toBe(data.ocrText);
    expect(host.lastChild).toBe(sibling);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
});
