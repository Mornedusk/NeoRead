import { TranslationStore } from "./useTranslations";
import { ReadingMarkIndex } from "./reading-mark-index";
// @vitest-environment jsdom
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  Annotation,
  PDFBlock,
  SearchResult,
  TranslationBlock,
} from "@neoread/core";
import { useTranslationPane } from "./useTranslationSelection";
import { useReadingMarks } from "./useReadingMarks";
import { noteAnchors } from "../readers/note-anchors";
const anchors = () => noteAnchors(host.querySelector(".pdf-reading")!);
const noteAnchor = (id: string) => anchors().find(id);
const t: TranslationBlock = {
  blockId: "p1-b1",
  sourceHash: "hash",
  status: "complete",
  target: "翻译句子。",
};
const blocks = [
  {
    id: t.blockId,
    text: "Original sentence.",
    page: 1,
    bounds: { x: 0, y: 0, width: 1, height: 1 },
  },
] as PDFBlock[];
const events = {
  location: vi.fn(),
  selection: vi.fn(),
  annotation: vi.fn(),
  annotationHover: vi.fn(),
};
let host: HTMLDivElement, root: Root;
const registry = new Map<string, Set<Range>>();
const box = (x: number) => new DOMRect(x, 0, 100, 20);
function App({
  reflow = false,
  annotations = [],
  translations = [t],
  searchQuery = "",
  searchResults = [],
}: {
  /** Reflowed PDF text: source and translation share one paragraph. */
  reflow?: boolean;
  annotations?: Annotation[];
  translations?: TranslationBlock[];
  searchQuery?: string;
  searchResults?: SearchResult[];
}) {
  const ref = useRef<HTMLDivElement>(null);
  const rows = useRef(new Map<string, HTMLElement>());
  const register = (node: HTMLElement | null) => {
    if (node) rows.current.set(t.blockId, node);
    else rows.current.delete(t.blockId);
  };
  const store = useRef(new TranslationStore()).current;
  store.apply(translations);
  useReadingMarks(
    ref,
    blocks,
    store,
    annotations,
    reflow ? "translation" : "parallel",
    events,
    rows,
    searchQuery,
    searchResults,
  );
  const badge = annotations.some((a) => a.id === "figure") ? (
    <button className="figure-note-marker" data-figure-note="figure" />
  ) : null;
  if (reflow)
    return (
      <div ref={ref} className="pdf-reading" data-reflow="">
        <div className="translation-panes" data-mode="translation">
          <div className="translation-document">
            <section
              data-reader-row="p1-b1"
              ref={register}
              data-reflow-block="p1-b1"
            >
              <div data-reflow-source="p1-b1">
                <span data-original="0">Original sentence.</span>
              </div>
              <div data-translation-block="p1-b1">
                {translations.length > 0 && (
                  <div data-target="0">翻译句子。</div>
                )}
              </div>
              {badge}
            </section>
          </div>
        </div>
      </div>
    );
  return (
    <div ref={ref} className="pdf-reading">
      <div className="page" data-page-number="1">
        <div className="textLayer">
          <span data-source>Original sentence.</span>
        </div>
      </div>
      <div className="translation-panes" data-mode="parallel">
        <div className="translation-document">
          <section data-reader-row="p1-b1" ref={register}>
            <div data-translation-block="p1-b1">
              <div data-target="0">翻译句子。</div>
            </div>
            {badge}
          </section>
        </div>
      </div>
    </div>
  );
}
async function render(view: React.ReactNode) {
  await act(async () => root.render(view));
  await act(async () => vi.advanceTimersToNextFrame());
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "Highlight",
    class extends Set<Range> {
      priority = 0;
      constructor(...ranges: Range[]) {
        super(ranges);
      }
    },
  );
  vi.stubGlobal("CSS", { highlights: registry, escape: String });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
    function (this: Element) {
      if (this.matches(".pdf-reading,.translation-document"))
        return new DOMRect(0, 0, 400, 100);
      return box(this.closest("[data-translation-block]") ? 200 : 0);
    },
  );
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    value: function (this: Range) {
      const el =
        this.startContainer.nodeType === 3
          ? this.startContainer.parentElement
          : (this.startContainer as Element);
      return [box(el?.closest("[data-translation-block]") ? 200 : 0)];
    },
  });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: function (this: Range) {
      return this.getClientRects()[0];
    },
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  registry.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  events.annotation.mockClear();
  events.annotationHover.mockClear();
  window.getSelection()?.removeAllRanges();
  delete (Element.prototype as Partial<Element>).animate;
});
const texts = (ranges: Set<Range> | undefined) =>
  [...(ranges ?? [])].map((r) => r.toString());
const search = () =>
  [...registry.entries()].find(([name]) => name.endsWith("-search"))?.[1];
it("highlights only matching words in translation and clears when search changes", async () => {
  const result: SearchResult = {
    id: "p1-b1:translation:0",
    blockId: "p1-b1",
    side: "translation",
    excerpt: "翻译句子。",
    location: { type: "pdf", page: 1 },
  };
  await render(<App searchQuery="翻译" searchResults={[result]} />);
  expect(texts(search())).toEqual(["翻译"]);
  await render(<App />);
  expect(search()).toBeUndefined();
});
it("maps search words through PDF text runs", async () => {
  const result: SearchResult = {
    id: "p1-b1:source:0",
    blockId: "p1-b1",
    side: "source",
    excerpt: "Original sentence.",
    location: { type: "pdf", page: 1 },
  };
  await render(<App searchQuery="Original" searchResults={[result]} />);
  expect(texts(search())).toEqual(["Original"]);
});
it("highlights search words in untranslated reflowed source text", async () => {
  const result: SearchResult = {
    id: "p1-b1:source:0",
    blockId: "p1-b1",
    side: "source",
    excerpt: "Original sentence.",
    location: { type: "pdf", page: 1 },
  };
  await render(
    <App
      reflow
      translations={[]}
      searchQuery="Original"
      searchResults={[result]}
    />,
  );
  expect(texts(search())).toEqual(["Original"]);
});
async function pointer(selector: string, type: string, x: number, buttons = 0) {
  await act(async () => {
    host.querySelector(selector)!.dispatchEvent(
      new MouseEvent(type, {
        bubbles: true,
        clientX: x,
        clientY: 5,
        buttons,
        button: 0,
      }),
    );
    await vi.advanceTimersByTimeAsync(125);
  });
}
it("opens a translated mark only on its own side", async () => {
  const annotation: Annotation = {
    id: "a",
    documentId: "doc",
    kind: "underline",
    quote: "翻译",
    note: "note",
    color: "#5b9fe8",
    createdAt: "",
    location: {
      type: "pdf",
      page: 1,
      translation: {
        ranges: [
          {
            blockId: t.blockId,
            sourceHash: t.sourceHash,
            start: 0,
            end: 2,
            quote: "翻译",
          },
        ],
      },
    },
  };
  await render(<App annotations={[annotation]} />);
  await pointer("[data-target]", "pointermove", 210);
  expect(events.annotationHover).toHaveBeenLastCalledWith(
    expect.objectContaining({ ids: ["a"] }),
  );
  let mark = [...registry.entries()].find(([name]) =>
    name.includes("-underline-"),
  )!;
  expect(texts(mark[1])).toEqual(["翻译"]);
  await render(<App annotations={[annotation]} />);
  mark = [...registry.entries()].find(([name]) =>
    name.includes("-underline-"),
  )!;
  expect(texts(mark[1])).toEqual(["翻译"]);
  expect(document.head.textContent).toContain("underline 2px #5b9fe8");
  await pointer("[data-source]", "pointermove", 10);
  expect(events.annotationHover).toHaveBeenLastCalledWith(null);
  await pointer("[data-source]", "pointerdown", 10, 1);
  await pointer("[data-source]", "click", 10);
  expect(events.annotation).not.toHaveBeenCalled();
  await pointer("[data-target]", "pointerdown", 210, 1);
  await pointer("[data-target]", "click", 210);
  expect(events.annotation).toHaveBeenCalledWith(
    expect.objectContaining({ ids: ["a"] }),
  );
  await render(<App annotations={[]} />);
  expect(
    [...registry.keys()].some((name) => name.includes("-underline-")),
  ).toBe(false);
});
it("draws split source anchors independently of translation", async () => {
  const a: Annotation = {
    id: "split-source",
    documentId: "doc",
    kind: "highlight",
    quote: "Original sentence.",
    note: "",
    color: "#6cc58c",
    createdAt: "",
    location: {
      type: "pdf",
      page: 1,
      sourceAnchors: [
        {
          blockId: "p1-b1",
          page: 1,
          source: "Original sentence.",
          bounds: { x: 0, y: 0, width: 1, height: 1 },
        },
      ],
    },
  };
  await render(<App translations={[]} annotations={[a]} />);
  const mark = [...registry.entries()].find(([name]) =>
    name.includes("-highlight-"),
  );
  expect(mark).toBeDefined();
  expect(texts(mark![1])).toEqual(["Original sentence."]);
  await pointer("[data-source]", "pointermove", 10);
  expect(events.annotationHover).toHaveBeenLastCalledWith(
    expect.objectContaining({ ids: ["split-source"] }),
  );
  await pointer("[data-target]", "pointermove", 210);
  expect(events.annotationHover).toHaveBeenLastCalledWith(null);
});

it("draws a reflow mark at its saved occurrence of repeated text", async () => {
  const text = "Original sentence.";
  const start = text.lastIndexOf("e");
  const a: Annotation = {
    id: "second-occurrence",
    documentId: "doc",
    kind: "highlight",
    quote: "e",
    note: "",
    color: "#6cc58c",
    createdAt: "",
    location: {
      type: "pdf",
      page: 1,
      sourceAnchors: [
        {
          blockId: "p1-b1",
          page: 1,
          source: "e",
          bounds: blocks[0].bounds,
          text,
          start,
          end: start + 1,
        },
      ],
    },
  };
  await render(<App reflow annotations={[a]} />);
  const mark = [...registry.entries()].find(([name]) =>
    name.includes("-highlight-"),
  );
  const range = [...mark![1]][0];
  expect(range.toString()).toBe("e");
  expect(range.startOffset).toBe(start);
});

it("draws both source and translation for a mixed reflow selection", async () => {
  const a: Annotation = {
    id: "mixed",
    documentId: "doc",
    kind: "highlight",
    quote: "Original sentence.翻译句子。",
    note: "",
    color: "#6cc58c",
    createdAt: "",
    location: {
      type: "pdf",
      page: 1,
      sourceAnchors: [
        {
          blockId: "p1-b1",
          page: 1,
          source: "Original sentence.",
          bounds: blocks[0].bounds,
        },
      ],
      translation: {
        ranges: [
          {
            blockId: "p1-b1",
            sourceHash: "hash",
            start: 0,
            end: 5,
            quote: "翻译句子。",
          },
        ],
      },
    },
  };
  await render(<App reflow annotations={[a]} />);
  const mark = [...registry.entries()].find(([name]) =>
    name.includes("-highlight-"),
  );
  expect(texts(mark![1])).toEqual(
    expect.arrayContaining(["Original sentence.", "翻译句子。"]),
  );
});

it("draws saved PDF source marks on reflowed text instead of the text layer", async () => {
  const a: Annotation = {
    id: "source",
    documentId: "doc",
    kind: "highlight",
    quote: "sentence",
    note: "",
    color: "#6cc58c",
    createdAt: "",
    location: {
      type: "pdf",
      page: 1,
      quote: "sentence",
      rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }],
    },
  };
  await render(<App reflow translations={[]} annotations={[a]} />);
  const mark = [...registry.entries()].find(([name]) =>
    name.includes("-highlight-"),
  );
  expect(texts(mark?.[1])).toEqual(["sentence"]);
  // The marked words open their note, as in the PDF text layer.
  await pointer("[data-original]", "pointermove", 10);
  expect(events.annotationHover).toHaveBeenLastCalledWith(
    expect.objectContaining({ ids: ["source"] }),
  );
});

it("marks noted reflow highlights with the reader's note bubble", async () => {
  const noted: Annotation = {
    id: "noted",
    documentId: "doc",
    kind: "highlight",
    quote: "sentence",
    note: "一条批注",
    color: "#6cc58c",
    createdAt: "",
    location: {
      type: "pdf",
      page: 1,
      quote: "sentence",
      rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }],
    },
  };
  const plain: Annotation = { ...noted, id: "plain", note: "" };
  await render(<App reflow annotations={[noted, plain]} />);
  const markers = document.querySelectorAll(
    ".translation-document > .neoread-note-layer .neoread-note-marker",
  );
  expect(markers).toHaveLength(1);
  expect(markers[0].closest(".translation-document")).toBe(
    host.querySelector(".translation-document"),
  );
});

it("drops the note bubble when its note is removed", async () => {
  const noted: Annotation = {
    id: "noted",
    documentId: "doc",
    kind: "highlight",
    quote: "sentence",
    note: "一条批注",
    color: "#6cc58c",
    createdAt: "",
    location: {
      type: "pdf",
      page: 1,
      quote: "sentence",
      rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }],
    },
  };
  await render(<App reflow annotations={[noted]} />);
  expect(
    document.querySelectorAll(".neoread-note-layer .neoread-note-marker"),
  ).toHaveLength(1);
  await render(<App reflow annotations={[]} />);
  expect(document.querySelector(".neoread-note-layer")).toBeNull();
});

it("anchors noted reflow highlights above their paragraph's right edge", async () => {
  const noted: Annotation = {
    id: "noted",
    documentId: "doc",
    kind: "highlight",
    quote: "sentence",
    note: "一条批注",
    color: "#6cc58c",
    createdAt: "",
    location: {
      type: "pdf",
      page: 1,
      quote: "sentence",
      rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }],
    },
  };
  await render(<App reflow annotations={[noted]} />);
  const found = noteAnchor("noted")!;
  const pane = host.querySelector(".translation-document")!;
  // Reflowed text does not zoom; the card lives in the pane's own layer.
  expect(found.scale).toBe(1);
  expect(found.container.parentElement).toBe(pane);
  expect(found.container.className).toBe("neoread-card-layer");
  // The paragraph is 100px wide; its first line starts at y = 0.
  expect(found.topRight!.getBoundingClientRect()).toMatchObject({
    x: 100,
    y: 0,
    width: 0,
  });
  await render(<App reflow annotations={[]} />);
  expect(noteAnchor("noted")).toBeUndefined();
  await act(async () => root.unmount());
  root = createRoot(host);
  expect(pane.querySelector(".neoread-card-layer")).toBeNull();
});

const figureNote: Annotation = {
  id: "figure",
  documentId: "doc",
  kind: "highlight",
  quote: "",
  note: "图片批注",
  color: "#6cc58c",
  createdAt: "",
  location: {
    type: "pdf",
    page: 2,
    rects: [{ x: 0, y: 0, width: 1, height: 1 }],
  },
};
it("anchors image-block notes above their block's right edge", async () => {
  await render(<App reflow annotations={[figureNote]} />);
  const found = noteAnchor("figure")!;
  expect(found.container.parentElement).toBe(
    host.querySelector(".translation-document"),
  );
  // The section is 100px wide from x = 0.
  expect(found.topRight!.getBoundingClientRect()).toMatchObject({
    x: 100,
    y: 0,
  });
  // A badge whose note was cleared shows no card.
  await render(<App reflow annotations={[{ ...figureNote, note: "" }]} />);
  expect(noteAnchor("figure")).toBeUndefined();
});

it("never moves a source figure note's card to the parallel translation side", async () => {
  // Parallel PDF: the badge in the translation row mirrors the PDF page's.
  await render(<App annotations={[figureNote]} />);

  expect(noteAnchor("figure")).toBeUndefined();
});

it("keeps a figure badge's hover from being cleared by a pending text dwell", async () => {
  await render(<App reflow annotations={[figureNote]} />);
  const badge = host.querySelector(".figure-note-marker")!;
  const move = (target: Element) =>
    act(async () => {
      target.dispatchEvent(
        new MouseEvent("pointermove", {
          bubbles: true,
          clientX: 10,
          clientY: 5,
        }),
      );
    });
  // Crossing the text schedules a dwell; reaching the badge must cancel it.
  await move(host.querySelector("[data-original]")!);
  await move(badge);
  events.annotationHover.mockClear();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(200);
  });
  expect(events.annotationHover).not.toHaveBeenCalled();
});

it("anchors a figure note's card in a translation-only pane", async () => {
  await render(<App annotations={[figureNote]} />);
  const pane = host.querySelector(".translation-document")!;
  host.querySelector<HTMLElement>(".translation-panes")!.dataset.mode =
    "translation";
  expect(noteAnchor("figure")?.container.parentElement).toBe(pane);
});

it("ignores toolbar entry, button updates and removal, then merges text and data in one frame", async () => {
  await render(<App reflow />);
  const changed = vi.spyOn(anchors(), "changed");
  const toolbar = document.createElement("div");
  toolbar.className = "translation-block-actions";
  const button = document.createElement("button");
  const body = host.querySelector("[data-target]")!;
  host.querySelector("section")!.append(toolbar);
  toolbar.append(button);
  await vi.advanceTimersByTimeAsync(32);
  button.textContent = "工具";
  body.append(button);
  toolbar.remove();
  await vi.advanceTimersByTimeAsync(32);
  button.remove();
  await vi.advanceTimersByTimeAsync(32);
  expect(changed).not.toHaveBeenCalled();
  await act(async () => root.render(<App reflow translations={[{ ...t }]} />));
  body.innerHTML = "<strong>翻译句子。</strong>";
  await vi.advanceTimersByTimeAsync(32);
  expect(changed).toHaveBeenCalledTimes(1);
});
it("rebuilds a lazy formula as a single hit box without losing annotation or search highlights", async () => {
  const annotation: Annotation = {
    ...figureNote,
    quote: "$x$",
    note: "公式",
    location: {
      type: "pdf",
      page: 1,
      translation: {
        ranges: [
          {
            blockId: t.blockId,
            sourceHash: t.sourceHash,
            start: 0,
            end: 3,
            quote: "$x$",
          },
        ],
      },
    },
  };
  const result: SearchResult = {
    id: "result",
    blockId: t.blockId,
    side: "translation",
    excerpt: "$x$",
    location: { type: "pdf", page: 1 },
  };
  await render(
    <App
      reflow
      annotations={[annotation]}
      searchQuery="$x$"
      searchResults={[result]}
    />,
  );
  const body = host.querySelector("[data-target]")!;
  body.innerHTML =
    '<span data-tex="x"><span class="katex"><i>x</i></span></span>';
  const math = body.querySelector(".katex")!;
  math.getClientRects = () =>
    [new DOMRect(200, 0, 150, 20)] as unknown as DOMRectList;
  await vi.advanceTimersByTimeAsync(32);
  const marks = math.getAttribute("data-formula-highlight");
  expect(marks).toContain("-highlight-");
  expect(marks).toContain("-search");
  await pointer(".katex", "pointermove", 330);
  expect(events.annotationHover).toHaveBeenLastCalledWith(
    expect.objectContaining({ ids: ["figure"] }),
  );
  await pointer(".katex", "pointerdown", 330);
  await pointer(".katex", "click", 330);
  expect(events.annotation).toHaveBeenCalledWith(
    expect.objectContaining({ ids: ["figure"] }),
  );
  expect(math.getAttribute("data-formula-highlight")).toBe(marks);
});
it("binds selection only while the source reflow pane is mounted, including host replacement", async () => {
  function Source({
    sourceReflow,
    version,
  }: {
    sourceReflow: boolean;
    version: number;
  }) {
    const pane = useRef<HTMLDivElement>(null);
    const bindPane = useTranslationPane(pane);
    return sourceReflow ? (
      <div key={version} ref={bindPane}>
        source
      </div>
    ) : null;
  }
  const add = vi.spyOn(document, "addEventListener");
  const remove = vi.spyOn(document, "removeEventListener");
  await render(<Source sourceReflow={false} version={0} />);
  await render(<Source sourceReflow version={1} />);
  const first = host.firstElementChild!;
  const range = document.createRange();
  range.selectNodeContents(first);
  window.getSelection()!.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));
  expect(first.hasAttribute("data-compact-selection")).toBe(true);
  await render(<Source sourceReflow version={2} />);
  expect(first.hasAttribute("data-compact-selection")).toBe(false);
  await render(<Source sourceReflow={false} version={2} />);
  const listeners = (calls: unknown[][]) =>
    calls.filter(([type]) => type === "selectionchange").map(([, fn]) => fn);
  expect(listeners(add.mock.calls)).toHaveLength(2);
  expect(listeners(remove.mock.calls)).toEqual(listeners(add.mock.calls));
  expect(registry.size).toBe(0);
});

it("does not walk unchanged translation bodies again during a streamed update", async () => {
  const annotation: Annotation = {
    ...figureNote,
    quote: "翻译",
    location: {
      type: "pdf",
      page: 1,
      translation: {
        ranges: [
          {
            blockId: t.blockId,
            sourceHash: t.sourceHash,
            start: 0,
            end: 2,
            quote: "翻译",
          },
        ],
      },
    },
  };
  await render(<App reflow annotations={[annotation]} />);
  const stable = host.querySelector("[data-translation-block]")!;
  const publish = vi.spyOn(registry, "set");
  const walk = vi.spyOn(document, "createTreeWalker");
  const query = vi.spyOn(stable, "querySelectorAll");
  const next = { ...t, blockId: "p1-b2" };
  await render(
    <App reflow annotations={[annotation]} translations={[t, next]} />,
  );
  expect(walk.mock.calls.some(([node]) => node === stable)).toBe(false);
  expect(query).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
  const mark = [...registry].find(([name]) => name.includes("-highlight-"));
  expect(texts(mark?.[1])).toEqual(["翻译"]);
});

it("indexes offscreen marks and search hits once across repeated window changes", () => {
  const rows = new Map([[t.blockId, host]]);
  const index = new ReadingMarkIndex(host, rows);
  const read = vi.fn();
  const annotations = Array.from(
    { length: 15000 },
    (_, i) =>
      ({
        get location() {
          read();
          return { type: "pdf", page: i + 2 };
        },
      }) as Annotation,
  );
  const searchResults = Array.from(
    { length: 15000 },
    (_, i) =>
      ({
        get blockId() {
          read();
          return "off" + i;
        },
      }) as SearchResult,
  );
  const data = {
    blocks,
    annotations,
    searchResults,
    searchQuery: "x",
    events,
    store: new TranslationStore(),
    version: 0,
  };
  index.update(data);
  index.search(data);
  read.mockClear();
  rows.clear();
  index.update(data);
  index.search(data);
  rows.set(t.blockId, host);
  index.update(data);
  index.search(data);
  expect(read).not.toHaveBeenCalled();
});
