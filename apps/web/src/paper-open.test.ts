import { beforeEach, expect, it, vi } from "vitest";
import { api } from "@neoread/api";
import type { Processing } from "@neoread/core";
import {
  openLibraryDocument,
  openLibraryDocuments,
  openLinkTarget,
  openWhenParsed,
  useReaderStore,
} from "./store";
import { paper } from "./papers/fixtures";

vi.mock("@neoread/api", () => ({
  api: {
    processing: vi.fn(),
    documents: vi.fn(),
    saveLibraryPreferences: vi.fn(async (value) => value),
  },
}));
const doc = paper();
const job = (patch: Partial<Processing> = {}): Processing => ({
  documentId: doc.id,
  phase: "learning",
  status: "running",
  pagesDone: 0,
  pagesTotal: 2,
  enabled: true,
  incomplete: false,
  translationsDone: 0,
  translationsTotal: 0,
  detail: "",
  updatedAt: "",
  ...patch,
});
beforeEach(() => {
  vi.resetAllMocks();
  useReaderStore.getState().open(null);
  useReaderStore.setState({
    documents: [doc],
    tabIds: [],
    linkTarget: null,
    libraryPreferences: {},
  });
});
it.each(["queued", "running", "paused", "waiting", "failed"] as const)(
  "blocks a paper whose parsing is %s",
  async (status) => {
    vi.mocked(api.processing).mockResolvedValue([job({ status })]);
    await expect(openLibraryDocument(doc)).rejects.toThrow(
      "论文飞速解析中，请稍等",
    );
    expect(useReaderStore.getState().active).toBeNull();
  },
);
it("blocks unknown and incomplete parsing", async () => {
  for (const jobs of [[], [job({ phase: "translating", incomplete: true })]]) {
    vi.mocked(api.processing).mockResolvedValue(jobs);
    await expect(openLibraryDocument(doc)).rejects.toThrow(
      "论文飞速解析中，请稍等",
    );
    expect(useReaderStore.getState().active).toBeNull();
  }
});
it.each(["running", "paused", "failed", "complete"] as const)(
  "opens parsed papers even when translation is %s",
  async (status) => {
    vi.mocked(api.processing).mockResolvedValue([
      job({ phase: "translating", status }),
    ]);
    expect(await openLibraryDocument(doc)).toBe(true);
    expect(useReaderStore.getState().active).toEqual(doc);
  },
);
it("allows retry after parsing completes", async () => {
  vi.mocked(api.processing)
    .mockResolvedValueOnce([job()])
    .mockResolvedValueOnce([job({ phase: "ready", status: "complete" })]);
  await expect(openLibraryDocument(doc)).rejects.toThrow();
  expect(await openLibraryDocument(doc)).toBe(true);
});
it("guards links without switching library or saving the blocked target", async () => {
  vi.mocked(api.processing).mockResolvedValue([job()]);
  await expect(openLinkTarget({ id: doc.id, page: 1 })).rejects.toThrow(
    "论文飞速解析中，请稍等",
  );
  expect(useReaderStore.getState().active).toBeNull();
  expect(useReaderStore.getState().linkTarget).toBeNull();
});
it("keeps books available without a processing request", async () => {
  const book = paper({ byChapter: true });
  useReaderStore.getState().setDocuments([book]);
  expect(await openLibraryDocument(book)).toBe(true);
  expect(api.processing).not.toHaveBeenCalled();
});
it("does not open when the processing request fails", async () => {
  vi.mocked(api.processing).mockRejectedValue(new Error("连接失败"));
  await expect(openLibraryDocument(doc)).rejects.toThrow("连接失败");
  expect(useReaderStore.getState().active).toBeNull();
});
it("does not replace a newer navigation with a late response", async () => {
  let resolve!: (jobs: Processing[]) => void;
  vi.mocked(api.processing).mockReturnValue(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const pending = openLibraryDocument(doc);
  const book = paper({ id: "book", byChapter: true });
  useReaderStore.getState().setDocuments([doc, book]);
  await openLibraryDocument(book);
  resolve([job({ phase: "ready" })]);
  expect(await pending).toBeUndefined();
  expect(useReaderStore.getState().active).toEqual(book);
});
it("opens a paper from Open With once parsing finishes", async () => {
  vi.useFakeTimers();
  try {
    vi.mocked(api.processing)
      .mockResolvedValueOnce([job()])
      .mockResolvedValueOnce([job({ pagesDone: 1 })])
      .mockResolvedValue([job({ phase: "ready", status: "complete" })]);
    const onWaiting = vi.fn();
    const opened = openWhenParsed(doc.id, onWaiting);
    await vi.advanceTimersByTimeAsync(0);
    expect(onWaiting).toHaveBeenCalledOnce();
    expect(useReaderStore.getState().active).toBeNull();
    await vi.advanceTimersByTimeAsync(2400);
    expect(api.processing).toHaveBeenCalledTimes(3);
    expect(await opened).toBe(true);
    expect(onWaiting).toHaveBeenCalledOnce();
    expect(useReaderStore.getState().active).toEqual(doc);
  } finally {
    vi.useRealTimers();
  }
});
it.each([
  [job({ status: "failed", detail: "解析失败" }), "解析失败"],
  [job({ status: "waiting", detail: "需要配置" }), "需要配置"],
  [
    job({ phase: "ready", status: "complete", incomplete: true }),
    "论文正文不完整，无法打开",
  ],
])("reports a paper from Open With that cannot open", async (state, error) => {
  vi.mocked(api.processing).mockResolvedValue([state]);
  await expect(openWhenParsed(doc.id, vi.fn())).rejects.toThrow(error);
  expect(useReaderStore.getState().active).toBeNull();
});
it("replaces an earlier Open With wait", async () => {
  vi.useFakeTimers();
  try {
    vi.mocked(api.processing).mockResolvedValue([job()]);
    const first = openWhenParsed(doc.id, vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    const book = paper({ id: "book", byChapter: true });
    useReaderStore.setState({ documents: [doc, book] });
    expect(await openWhenParsed(book.id, vi.fn())).toBe(true);
    vi.mocked(api.processing).mockResolvedValue([
      job({ phase: "ready", status: "complete" }),
    ]);
    await vi.advanceTimersByTimeAsync(1200);
    expect(await first).toBeUndefined();
    expect(useReaderStore.getState().active).toEqual(book);
  } finally {
    vi.useRealTimers();
  }
});

it("opens only ready items from a single batch snapshot, including books", async () => {
  const ready = paper({ id: "ready" }),
    book = paper({ id: "book", byChapter: true });
  const docs = [doc, book, ready];
  useReaderStore.getState().setDocuments(docs);
  vi.mocked(api.processing).mockResolvedValue([
    job(),
    job({ documentId: ready.id, phase: "ready" }),
  ]);
  expect(await openLibraryDocuments(docs)).toEqual({
    status: "opened",
    opened: ["book", "ready"],
    skipped: [doc.id],
  });
  expect(api.processing).toHaveBeenCalledOnce();
  expect(useReaderStore.getState().tabIds).toEqual(["book", "ready"]);
  expect(useReaderStore.getState().active).toBe(book);
});
it("leaves tabs intact when no paper can open or processing fails", async () => {
  vi.mocked(api.processing)
    .mockResolvedValueOnce([])
    .mockRejectedValueOnce(new Error("offline"));
  expect(await openLibraryDocuments([doc])).toMatchObject({
    status: "blocked",
    skipped: [doc.id],
  });
  await expect(openLibraryDocuments([doc])).rejects.toThrow("offline");
  expect(useReaderStore.getState().tabIds).toEqual([]);
});
it("supersedes system queries and late link lookups with manual navigation", async () => {
  const book = paper({ id: "book", byChapter: true });
  const store = useReaderStore.getState();
  store.setDocuments([doc, book]);
  vi.mocked(api.processing).mockResolvedValue([job({ phase: "ready" })]);
  const first = openWhenParsed(doc.id, vi.fn());
  store.open(book);
  expect(await first).toBeUndefined();
  vi.mocked(api.documents).mockResolvedValue([
    paper({ id: "late", byChapter: true }),
  ]);
  const link = openLinkTarget({ id: "late", page: 2 });
  await openLibraryDocument(book);
  expect(await link).toBeUndefined();
  expect(useReaderStore.getState().active).toBe(book);
  expect(useReaderStore.getState().linkTarget).toBeNull();
});
it("stops on deletion between polls and never waits for a missing job", async () => {
  vi.useFakeTimers();
  try {
    vi.mocked(api.processing)
      .mockResolvedValueOnce([])
      .mockResolvedValue([job()]);
    await expect(openWhenParsed(doc.id, vi.fn())).rejects.toThrow(
      "找不到论文解析任务",
    );
    const pending = openWhenParsed(doc.id, vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    useReaderStore.getState().setDocuments([]);
    await vi.advanceTimersByTimeAsync(1200);
    expect(await pending).toBe(false);
    expect(api.processing).toHaveBeenCalledTimes(2);
    expect(useReaderStore.getState().active).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
