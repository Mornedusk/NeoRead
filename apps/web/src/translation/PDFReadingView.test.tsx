// @vitest-environment jsdom
import * as motion from "../motion";
import type { NavigationToken } from "../readers/navigation-token";
import { copyText } from "../chat/clipboard";
import { blockActionsHold } from "../BlockActions";
import { useReaderStore } from "../store";
import { TooltipProvider } from "@neoread/ui/components/tooltip";
import { Workspace } from "../Workspace";
import { paper } from "../papers/fixtures";
import { act, useEffect, useMemo, useState, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "@neoread/api";
import {
  defaultTheme,
  type Document,
  type PDFBlock,
  type ReaderAdapter,
  type ReaderEvents,
  type ReaderTheme,
  type SearchResult,
  type TranslationBlock,
  type TOCItem,
} from "@neoread/core";
import type { ReadingMode } from "./reading-mode";
const fixture = vi.hoisted(() => ({
  events: undefined as ReaderEvents | undefined,
  mounts: 0,
  outline: undefined as undefined | ((items: TOCItem[]) => void),
  renderMarkdown: vi.fn(),
  setReadingMode: undefined as ((mode: ReadingMode) => void) | undefined,
  ready: undefined as ReaderAdapter | undefined,
  translations: [] as TranslationBlock[],
  push: undefined as
    | ((
        event:
          | { event: "snapshot"; data: TranslationBlock[] }
          | { event: "translation"; data: TranslationBlock },
      ) => void)
    | undefined,
  signal: undefined as AbortSignal | undefined,
}));
vi.mock("@neoread/api", () => ({
  api: {
    annotationStream: vi.fn(async (_id, signal) => {
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    }),
    chatSessions: vi.fn(async () => []),
    navigation: vi.fn(async () => ({ revision: 0, entries: {} })),
    assistance: vi.fn(async () => undefined),
    setReadingFocus: vi.fn(async () => undefined),
    clearReadingFocus: vi.fn(async () => undefined),
    blocks: vi.fn(async () => []),
    chapterTranslationStatus: vi.fn(async () => ({
      key: "chapter",
      pending: 0,
      running: 0,
      idle: 0,
      unparsed: 0,
    })),
    translateRange: vi.fn(async () => ({ parsing: false })),
    translationStream: vi.fn(
      async (
        _id: string,
        signal: AbortSignal,
        onEvent: NonNullable<typeof fixture.push>,
      ) => {
        fixture.push = onEvent;
        fixture.signal = signal;
        onEvent({ event: "snapshot", data: fixture.translations });
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      },
    ),
    translate: vi.fn(async () => ({ queued: true })),
  },
  blockImageURL: (_doc: string, _id: string, path: string) => path,
}));
vi.mock("../workspace/ReaderSidebar", () => ({
  ReaderSidebar: () => <aside />,
}));
vi.mock("../workspace/AssistantSidebar", () => ({
  AssistantSidebar: () => null,
}));
vi.mock("../workspace/ReaderOverlays", () => ({ ReaderOverlays: () => null }));
vi.mock("../workspace/WorkspaceToolbar", () => ({
  WorkspaceToolbar: () => null,
}));
vi.mock("../chat/clipboard", () => ({
  copyText: vi.fn(async () => true),
  copyImage: vi.fn(async () => true),
}));
vi.mock(import("../chat/MessageMarkdown"), async (importOriginal) => {
  const actual = await importOriginal();
  const { memo } = await import("react");
  return {
    ...actual,
    MessageMarkdown: memo(
      (props: ComponentProps<typeof actual.MessageMarkdown>) => {
        fixture.renderMarkdown(props.content);
        return <actual.MessageMarkdown {...props} />;
      },
    ),
  };
});
const adapter = {
  open: vi.fn(async () => {}),
  getTOC: vi.fn(async () => []),
  getLocation: () => ({ type: "pdf", page: 1 }),
  goTo: vi.fn(async () => {}),
  next: vi.fn(async () => {}),
  previous: vi.fn(async () => {}),
  search: vi.fn(async () => []),
  getSelection: () => null,
  clearSelection: vi.fn(),
  highlight: vi.fn(async () => {}),
  setTheme: vi.fn(async () => {}),
  getContext: vi.fn(async () => ""),
  destroy: vi.fn(async () => {}),
  focusBlock: vi.fn(async () => {}),
  captureSourceZoom: vi.fn(),
  restoreSourceZoom: vi.fn(),
  discardSourceZoom: vi.fn(),
  flashReference: vi.fn(),
  cancelBlockFocus: vi.fn(),
  followBlock: vi.fn(async () => {}),
  hoverBlock: vi.fn(),
} as unknown as ReaderAdapter;
vi.mock("../ReaderView", () => ({
  ReaderView: ({
    events,
    onReady,
    onOutlineChange,
  }: {
    events: ReaderEvents;
    onReady: (a: ReaderAdapter) => void;
    onOutlineChange: (items: TOCItem[]) => void;
  }) => {
    fixture.events = events;
    fixture.outline = onOutlineChange;
    useEffect(() => {
      fixture.mounts++;
      onReady(adapter);
      return () => {
        fixture.mounts--;
      };
    }, []);
    return <div>PDF 原文</div>;
  },
}));
import { useReaderNavigation } from "../workspace/useReaderNavigation";
import { useWorkspaceLifetime } from "../workspace/useWorkspaceLifetime";
import { flushProgress } from "../progress";
vi.mock("../progress", () => ({
  flushProgress: vi.fn(async () => {}),
  scheduleProgress: vi.fn(),
}));
import { PDFReadingView } from "./PDFReadingView";
import { ReflowBlockOverlay } from "../readers/reflow-block-focus";
let root: Root, host: HTMLDivElement;
const events = { location: vi.fn(), selection: vi.fn(), annotation: vi.fn() };
const batchResize = new Map<Element, ResizeObserverCallback>();
const rowResizes = new Map<Element, () => void>();
beforeEach(async () => {
  batchResize.clear();
  rowResizes.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.setReadingMode = undefined;
  fixture.mounts = 0;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private notify: ResizeObserverCallback) {}
      unobserve(element: Element) {
        if (element.firstElementChild)
          rowResizes.delete(element.firstElementChild);
      }
      observe(element: Element) {
        if (element.hasAttribute("data-virtual-row")) {
          batchResize.set(element, this.notify);
          const row = element.firstElementChild!;
          rowResizes.set(row, () =>
            this.notify(
              [
                {
                  target: element,
                  contentRect: row.getBoundingClientRect(),
                } as ResizeObserverEntry,
              ],
              this as unknown as ResizeObserver,
            ),
          );
        }
      }
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  fixture.translations = [
    {
      blockId: "p1-b1",
      sourceHash: "hash",
      status: "complete",
      target: "第一句。第二句。",
    },
  ];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await renderView();
});
function ControlledPDFReadingView({
  initialMode = "source",
  ...props
}: Omit<
  ComponentProps<typeof PDFReadingView>,
  "readingMode" | "onReadingModeChange"
> & {
  initialMode?: ReadingMode;
}) {
  const [readingMode, setReadingMode] = useState<ReadingMode>(initialMode);
  fixture.setReadingMode = setReadingMode;
  const theme = useMemo(
    () => ({
      ...props.theme,
      textReflow:
        readingMode === "reflow" ||
        (readingMode === "source" && props.theme.sourceReflow === true),
    }),
    [props.theme, readingMode],
  );
  return (
    <PDFReadingView
      {...props}
      theme={theme}
      readingMode={readingMode}
      onReadingModeChange={setReadingMode}
    />
  );
}
async function renderView(
  theme: ReaderTheme = defaultTheme,
  extraBlocks: PDFBlock[] = [],
  searchResults: SearchResult[] = [],
  sidebarsOpen = { left: true, right: true },
  progress?: Document["progress"],
  requestedMode?: ReadingMode,
  active = true,
) {
  await act(async () =>
    root.render(
      <ControlledPDFReadingView
        initialMode={requestedMode}
        active={active}
        document={{ id: "doc", type: "pdf", progress } as Document}
        theme={{
          ...theme,
          readerLayout: {
            ...theme.readerLayout,
            navigationOpen: sidebarsOpen.left,
            assistantOpen: sidebarsOpen.right,
          },
        }}
        annotations={[]}
        searchResults={searchResults}
        blocks={[
          {
            id: "p1-b1",
            page: 1,
            label: "text",
            text: "First sentence. Second sentence.",
            bounds: { x: 0.1, y: 0.2, width: 0.3, height: 0.3 },
          },
          ...extraBlocks,
        ]}
        events={events}
        onOutlineChange={() => {}}
        onReady={(a) => {
          fixture.ready = a;
        }}
      />,
    ),
  );
  if (requestedMode)
    await act(async () => fixture.setReadingMode!(requestedMode));
}

function textPage(page: number): PDFBlock {
  return {
    id: "p" + page,
    page,
    label: "text",
    text: "Page " + page,
    bounds: { x: 0, y: 0, width: 1, height: 0.1 },
  };
}

it("waits for the book outline and invalidates confirmation when the chapter changes without a page turn", async () => {
  vi.useFakeTimers();
  try {
    await act(async () =>
      root.render(
        <ControlledPDFReadingView
          key="book"
          document={
            {
              id: "book",
              type: "pdf",
              byChapter: true,
              progress: { type: "pdf", page: 25 },
            } as Document
          }
          theme={defaultTheme}
          annotations={[]}
          blocks={Array.from({ length: 100 }, (_, i) => textPage(i + 1))}
          events={events}
          onOutlineChange={() => {}}
          onReady={() => {}}
        />,
      ),
    );
    const settle = async () =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
    await settle();
    await click("翻译本章");
    expect(api.chapterTranslationStatus).not.toHaveBeenCalled();
    expect(api.translateRange).not.toHaveBeenCalled();

    const deliver = async (starts: number[]) =>
      act(async () =>
        fixture.outline!(
          starts.map((page) => ({
            id: "chapter-" + page,
            label: String(page),
            children: [],
            location: { type: "pdf", page },
          })),
        ),
      );
    await deliver([]);
    await settle();
    expect(api.chapterTranslationStatus).toHaveBeenLastCalledWith(
      "book",
      { fromPage: 24, toPage: 26 },
      expect.any(AbortSignal),
    );
    await click("重新翻译本章");
    expect(document.querySelector('[role="alertdialog"]')).toBeTruthy();
    await deliver([1, 20, 41]);
    await settle();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(api.chapterTranslationStatus).toHaveBeenLastCalledWith(
      "book",
      { fromPage: 20, toPage: 40 },
      expect.any(AbortSignal),
    );
    await click("重新翻译本章");
    const confirm = Array.from(document.querySelectorAll("button")).find(
      (button) => button.textContent === "开始重新翻译",
    )!;
    await act(async () => confirm.click());
    expect(api.translateRange).toHaveBeenCalledExactlyOnceWith(
      "book",
      20,
      40,
      true,
    );
  } finally {
    vi.useRealTimers();
  }
});

it("uses repaired text for search and focuses the matching block", async () => {
  const results = await fixture.ready!.search("第二句");
  expect(results).toHaveLength(1);
  expect(results[0]).toMatchObject({ blockId: "p1-b1", side: "translation" });
  await renderView(defaultTheme, [], results);
  await click("对照");
  expect(
    host
      .querySelector('[data-reader-row="p1-b1"]')
      ?.hasAttribute("data-search-hit"),
  ).toBe(true);
  await act(async () =>
    fixture.ready!.focusLocation!(results[0].location, results[0].side),
  );
  expect(adapter.focusBlock).toHaveBeenCalledWith("p1-b1", "parallel");
  expect(adapter.flashReference).not.toHaveBeenCalled();
});

it("retains PDF.js search on pages without parsed blocks", async () => {
  adapter.getPageCount = () => 2;
  vi.mocked(adapter.search).mockResolvedValueOnce([
    { id: "2", excerpt: "raw page", location: { type: "pdf", page: 2 } },
  ]);
  const results = await fixture.ready!.search("raw");
  expect(results).toMatchObject([
    { id: "2", location: { type: "pdf", page: 2 } },
  ]);
  delete adapter.getPageCount;
});

afterEach(async () => {
  await act(async () => root.unmount());
  useReaderStore.getState().setTheme({ reducedMotion: false });
  host.remove();
  window.getSelection()?.removeAllRanges();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function click(label: string) {
  const button = Array.from(
    host.querySelectorAll<HTMLButtonElement>("button"),
  ).find(
    (b) => b.textContent === label || b.getAttribute("aria-label") === label,
  )!;
  expect(button).toBeTruthy();
  await act(async () => button.click());
  if (["对照", "原文", "重排", "译文"].includes(label) && !vi.isFakeTimers()) {
    await act(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
    });
  }
}
async function press(target: Element, button = 0) {
  await act(async () => {
    target.dispatchEvent(
      new MouseEvent("pointerdown", { bubbles: true, button }),
    );
  });
}

async function dragParagraph(selector?: string) {
  const sentence = host.querySelector(
    selector ?? "[data-translation-block] p",
  )!;
  await press(sentence);
  const range = document.createRange();
  range.selectNodeContents(sentence);
  if (!selector) range.setStart(sentence.firstChild!, 4);
  Object.assign(range, {
    getBoundingClientRect: () => new DOMRect(50, 50, 80, 20),
  });
  const selected = window.getSelection()!;
  selected.removeAllRanges();
  selected.addRange(range);
  expect(selected.toString().trim()).toBeTruthy();
  return {
    sentence,
    selected,
    pane: sentence.closest<HTMLElement>(".translation-document")!,
  };
}

async function selectSecondPhrase() {
  const drag = await dragParagraph();
  await act(async () => {
    drag.sentence.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
  });
  return drag;
}

function expectSelectionCleared() {
  expect(events.selection).toHaveBeenLastCalledWith(null);
  expect(fixture.ready!.getSelection()).toBeNull();
}

it.each(["译文", "重排", "对照"])(
  "clears a settled %s selection on displacement, even within a drag scroll burst",
  async (mode) => {
    await click(mode);
    const { sentence, pane, selected } = await dragParagraph(
      mode === "重排" ? "[data-reflow-source]" : "[data-translation-block] p",
    );
    const scroll = async (top: number) =>
      act(async () => {
        pane.scrollTop = top;
        pane.dispatchEvent(new Event("scroll"));
      });
    await scroll(100);
    expect(selected.toString()).toBe(sentence.textContent);
    await act(async () => {
      sentence.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
    });
    await scroll(100);
    expect(fixture.ready!.getSelection()?.text).toBe(
      sentence.textContent?.trim(),
    );
    await scroll(101);
    expectSelectionCleared();
    expect(selected.rangeCount).toBe(0);
  },
);

it("clears a selection on external, paragraph action and image presses", async () => {
  await renderView(defaultTheme, [
    { ...textPage(2), label: "chart", text: "", image: "figure.png" },
  ]);
  await click("对照");
  const { pane, selected, sentence } = await selectSecondPhrase();
  expect(fixture.ready!.getSelection()?.text).toBe("第二句。");
  await press(host.querySelector('[role="tab"]')!, 2);
  expectSelectionCleared();
  expect(selected.rangeCount).toBe(0);
  await selectSecondPhrase();
  await act(async () => {
    sentence.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
  });
  await press(pane.querySelector(".block-actions button")!);
  expectSelectionCleared();
  expect(selected.rangeCount).toBe(0);
  const image = pane.querySelector("button.translation-image img")!;
  await act(async () => {
    image.dispatchEvent(new Event("load"));
  });
  await selectSecondPhrase();
  await press(image);
  expectSelectionCleared();
  expect(selected.rangeCount).toBe(0);
});

it("clears a double-clicked sentence on Escape without reopening on keyup", async () => {
  await click("重排");
  const sentence = host.querySelector("[data-reflow-source]")!;
  const createRange = document.createRange.bind(document);
  vi.spyOn(document, "createRange").mockImplementation(() =>
    Object.assign(createRange(), {
      getBoundingClientRect: () => new DOMRect(0, 0, 100, 20),
    }),
  );
  await act(async () => {
    const word = document.createRange();
    word.setStart(sentence.firstChild!, 0);
    word.setEnd(sentence.firstChild!, 5);
    window.getSelection()!.addRange(word);
    sentence.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  });
  expect(fixture.ready!.getSelection()?.text).toBe("First sentence.");
  await act(async () => {
    for (const type of ["keydown", "keyup"])
      sentence.dispatchEvent(
        new KeyboardEvent(type, { bubbles: true, key: "Escape" }),
      );
  });
  expectSelectionCleared();
  expect(window.getSelection()!.rangeCount).toBe(0);
});

it.each([
  "empty",
  "collapsed",
  "unmounted",
  "outside",
  "cross-pane",
  "whitespace",
])(
  "dismisses the toolbar on %s selectionchange without clearing another range",
  async (reason) => {
    await click("译文");
    const { sentence, selected, pane } = await selectSecondPhrase();
    document.dispatchEvent(new Event("selectionchange"));
    expect(fixture.ready!.getSelection()?.text).toBe("第二句。");
    const outside = host.querySelector('[role="tab"]')!;
    if (reason === "empty") selected.removeAllRanges();
    if (reason === "collapsed") selected.collapseToStart();
    if (reason === "unmounted")
      sentence.closest("[data-virtual-row]")!.remove();
    if (reason === "outside") selected.selectAllChildren(outside);
    if (reason === "cross-pane") selected.extend(outside, 0);
    if (reason === "whitespace") {
      const spaces = document.createTextNode("   ");
      pane.append(spaces);
      selected.selectAllChildren(spaces);
    }
    const before = selected.toString();
    document.dispatchEvent(new Event("selectionchange"));
    expectSelectionCleared();
    expect(selected.toString()).toBe(before);
  },
);

it("lets the owning PDF clear after translation input, and ignores stale PDF clears for translated text", async () => {
  await click("对照");
  const source = { text: "First", location: { type: "pdf" as const, page: 1 } };
  fixture.events!.selection(source);
  const pane = host.querySelector(".translation-document")!;
  await act(async () => {
    pane.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
    pane.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
  });
  expect(fixture.ready!.getSelection()).toBe(source);
  fixture.events!.selection(null);
  expectSelectionCleared();
  fixture.events!.selection(source);
  expectSelectionCleared();
  await selectSecondPhrase();
  fixture.events!.selection(null);
  expect(fixture.ready!.getSelection()?.text).toBe("第二句。");
});

it.each(["inactive", "source", "reflow", "unmount"] as const)(
  "ends the pane selection on %s",
  async (transition) => {
    await click("译文");
    const { selected } = await selectSecondPhrase();
    expect(fixture.ready!.getSelection()?.text).toBe("第二句。");
    if (transition === "inactive")
      await renderView(
        defaultTheme,
        [],
        [],
        undefined,
        undefined,
        "translation",
        false,
      );
    else if (transition === "unmount") await act(async () => root.render(null));
    else await act(async () => fixture.setReadingMode!(transition));
    expectSelectionCleared();
    expect(selected.toString()).toBe("");
  },
);

it("never removes a foreground range when an adapter is cleared", async () => {
  await click("译文");
  const { selected } = await selectSecondPhrase();
  const outside = host.querySelector('[role="tab"]')!;
  selected.selectAllChildren(outside);
  fixture.ready!.clearSelection();
  expectSelectionCleared();
  expect(selected.toString()).toBe(outside.textContent);
});

it("dismisses a reflow annotation on displacement or an outside press", async () => {
  const image = {
    ...textPage(2),
    label: "chart",
    text: "",
    image: "figure.png",
  };
  await act(async () =>
    root.render(
      <ControlledPDFReadingView
        document={paper({ id: "doc" })}
        theme={defaultTheme}
        blocks={[image]}
        events={events}
        annotations={[
          {
            id: "figure",
            documentId: "doc",
            kind: "highlight",
            quote: "",
            note: "图片批注",
            color: "#6cc58c",
            createdAt: "",
            location: { type: "pdf", page: 2, rects: [image.bounds] },
          },
        ]}
        onReady={() => {}}
        onOutlineChange={() => {}}
      />,
    ),
  );
  await click("重排");
  const badge = host.querySelector<HTMLButtonElement>(
    '[data-figure-note="figure"]',
  )!;
  const pane = badge.closest<HTMLElement>(".translation-document")!;
  const open = async () => {
    await press(badge);
    await act(async () => {
      badge.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
      badge.click();
      pane.dispatchEvent(new Event("scroll"));
    });
    expect(events.annotation).toHaveBeenLastCalledWith(
      expect.objectContaining({ ids: ["figure"] }),
    );
  };
  await open();
  await act(async () => {
    pane.scrollTop = 40;
    pane.dispatchEvent(new Event("scroll"));
  });
  expect(events.annotation).toHaveBeenLastCalledWith(null);
  await open();
  await press(document.body);
  expect(events.annotation).toHaveBeenLastCalledWith(null);
});

it.each([false, true])(
  "keeps the workspace toolbar usable with context menu mode %s",
  async (contextMenu) => {
    const theme = useReaderStore.getState().theme;
    const doc = paper({ id: "toolbar" });
    const readingTheme: ReaderTheme = {
      ...defaultTheme,
      documentReadingModes: { [doc.id]: "translation" },
      selectionToolbarOnContextMenu: contextMenu,
    };
    vi.mocked(api.blocks).mockResolvedValueOnce([
      { ...textPage(1), id: "p1-b1", text: "First sentence. Second sentence." },
    ]);
    useReaderStore.setState({ theme: readingTheme });
    try {
      await act(async () =>
        root.render(
          <TooltipProvider>
            <Workspace
              document={doc}
              theme={readingTheme}
              onBack={() => {}}
              onSettings={() => {}}
            />
          </TooltipProvider>,
        ),
      );
      const { sentence, selected, pane } = await selectSecondPhrase();
      const toolbar = () =>
        host.querySelector('.selection-bar[aria-label="选中文字操作"]');
      expect(!!toolbar()).toBe(!contextMenu);
      await press(sentence, 2);
      const menu = new MouseEvent("contextmenu", {
        bubbles: true,
        button: 2,
        cancelable: true,
      });
      await act(async () => {
        sentence.dispatchEvent(menu);
      });
      expect(menu.defaultPrevented).toBe(contextMenu);
      expect(toolbar()).toBeTruthy();
      await press(toolbar()!.querySelector("button")!);
      expect(toolbar()).toBeTruthy();
      expect(selected.toString()).toBe("第二句。");
      await act(async () => {
        pane.scrollTop += 100;
        pane.dispatchEvent(new Event("scroll"));
      });
      expect(toolbar()).toBeNull();
      expect(selected.rangeCount).toBe(0);
      await selectSecondPhrase();
      expect(!!toolbar()).toBe(!contextMenu);
      await press(host.querySelector("aside")!);
      expect(toolbar()).toBeNull();
      expect(selected.rangeCount).toBe(0);
    } finally {
      await act(async () => root.render(null));
      useReaderStore.setState({ theme });
    }
  },
);

it("follows a committed selection once, preserving the owner and ignoring recapture when sync is off", async () => {
  await click("对照");
  vi.mocked(adapter.followBlock!).mockClear();
  const { sentence, selected, pane } = await selectSecondPhrase();
  expect(adapter.followBlock).toHaveBeenCalledTimes(1);
  const top = pane.scrollTop;
  await act(async () => {
    sentence.dispatchEvent(
      new MouseEvent("pointerup", { button: 2, bubbles: true }),
    );
    sentence.dispatchEvent(
      new KeyboardEvent("keyup", { key: "Control", bubbles: true }),
    );
    document.dispatchEvent(new Event("selectionchange"));
  });
  expect(selected.toString()).toBe("第二句。");
  expect(pane.scrollTop).toBe(top);
  expect(adapter.followBlock).toHaveBeenCalledTimes(1);
  await click("关闭同步滚动");
  await selectSecondPhrase();
  expect(adapter.followBlock).toHaveBeenCalledTimes(1);
});
it("uses only the historical page when a translated annotation points at a reused ID", async () => {
  await click("对照");
  vi.mocked(adapter.focusBlock!).mockClear();
  await act(async () =>
    fixture.ready!.focusLocation!({
      type: "pdf",
      page: 1,
      translation: {
        ranges: [
          {
            blockId: "p1-b1",
            sourceHash: "obsolete",
            quote: "历史摘录",
            unresolved: true,
          },
        ],
      },
    }),
  );
  expect(adapter.focusBlock).not.toHaveBeenCalled();
  expect(adapter.goTo).toHaveBeenCalledWith({ type: "pdf", page: 1 });
});
it("switches modes without recreating the PDF or marking the opposite selection", async () => {
  await click("对照");
  expect(adapter.focusBlock).not.toHaveBeenCalled();
  await act(async () =>
    fixture.events!.selection({
      text: "Second",
      location: {
        type: "pdf",
        page: 1,
        rects: [{ x: 0.1, y: 0.25, width: 0.2, height: 0.02 }],
      },
    }),
  );
  await click("译文");
  expect(host.querySelector(".translation-source")?.hasAttribute("inert")).toBe(
    true,
  );
  await click("原文");
  expect(host.querySelector(".translation-document")).toBeNull();
  expect(adapter.destroy).not.toHaveBeenCalled();
});
it("keeps the translated selection and navigation metadata without marking the original", async () => {
  const highlights = new Map<string, Set<Range>>();
  vi.stubGlobal("CSS", { highlights });
  vi.stubGlobal(
    "Highlight",
    class extends Set<Range> {
      constructor(...ranges: Range[]) {
        super(ranges);
      }
    },
  );
  await click("对照");
  const sentence = host.querySelector("[data-translation-block] p")!;
  await act(async () =>
    sentence.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })),
  );
  const range = document.createRange();
  range.selectNodeContents(sentence);
  range.setStart(sentence.firstChild!, 4);
  Object.assign(range, {
    getBoundingClientRect: () => new DOMRect(200, 100, 80, 20),
  });
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));
  expect(
    [...highlights.get("neoread-translation-selection")!][0].toString(),
  ).toBe("第二句。");
  expect(
    host
      .querySelector(".translation-document")
      ?.hasAttribute("data-compact-selection"),
  ).toBe(true);
  await act(async () =>
    sentence.dispatchEvent(new MouseEvent("pointerup", { bubbles: true })),
  );
  expect(events.selection).toHaveBeenLastCalledWith(
    expect.objectContaining({
      text: "第二句。",
      location: expect.objectContaining({
        translation: expect.objectContaining({
          ranges: [
            expect.objectContaining({
              blockId: "p1-b1",
              start: 4,
              end: 8,
              quote: "第二句。",
            }),
          ],
        }),
      }),
    }),
  );
  expect(adapter.followBlock).toHaveBeenCalledWith({
    blockId: "p1-b1",
    fraction: 0.5,
  });
  expect(window.getSelection()?.toString()).toBe("第二句。");
  await click("关闭同步滚动");
  vi.mocked(adapter.focusBlock!).mockClear();
  await act(async () =>
    fixture.ready!.focusLocation!(fixture.ready!.getSelection()!.location),
  );
  expect(adapter.focusBlock).toHaveBeenCalledExactlyOnceWith(
    "p1-b1",
    "parallel",
  );
  await act(async () => fixture.ready!.clearSelection());
  expect(events.selection).toHaveBeenLastCalledWith(null);
  document.dispatchEvent(new Event("selectionchange"));
  expect(highlights.has("neoread-translation-selection")).toBe(false);
});
it("fits the source width on mode changes without focusing a paragraph", async () => {
  for (const label of ["对照", "译文", "对照", "原文"]) {
    vi.mocked(adapter.setTheme).mockClear();
    await click(label);
    expect(adapter.setTheme).toHaveBeenCalledWith(
      expect.objectContaining({ zoom: "width" }),
    );
    expect(adapter.focusBlock).not.toHaveBeenCalled();
  }
  vi.mocked(adapter.setTheme).mockClear();
  await renderView({ ...defaultTheme, translationFontSize: 1.2 });
  expect(adapter.setTheme).not.toHaveBeenCalled();
});

it("navigates to the matching bibliography block and restores the translated viewport fraction", async () => {
  await renderView(defaultTheme, [
    {
      id: "p9-first",
      page: 9,
      label: "text",
      text: "Before references",
      bounds: { x: 0.1, y: 0.1, width: 0.3, height: 0.1 },
    },
    {
      id: "p9-ref",
      page: 9,
      label: "reference_content",
      text: "[6] Reference",
      bounds: { x: 0.1, y: 0.6, width: 0.3, height: 0.2 },
    },
  ]);
  await click("译文");
  const { pane } = translationGeometry();
  // Any row can be measured during the midpoint search, including the
  // paragraph between the current location and the bibliography.
  const preceding = host.querySelector<HTMLElement>(
    '[data-reader-row="p9-first"]',
  )!;
  preceding.getBoundingClientRect = () =>
    new DOMRect(40, 900 - pane.scrollTop, 520, 200);
  const reference = host.querySelector<HTMLElement>(
    '[data-reader-row="p9-ref"]',
  )!;
  reference.getBoundingClientRect = () =>
    new DOMRect(40, 1200 - pane.scrollTop, 520, 200);
  pane.scrollTop = 400;
  await act(async () => {
    pane.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
    pane.dispatchEvent(new Event("scroll", { bubbles: true }));
    await new Promise(requestAnimationFrame);
  });
  const origin = fixture.ready!.getLocation();
  expect(origin).toEqual({
    type: "pdf",
    page: 1,
    x: 0.1,
    y: 0.35,
    reflowPosition: { page: 1, blockId: "p1-b1" },
  });
  await act(async () =>
    fixture.ready!.goTo({ type: "pdf", page: 9, x: 0.1, y: 0.7 }),
  );
  expect(pane.scrollTop).toBeCloseTo(1000);
  expect(fixture.ready!.isNear?.(origin)).toBe(false);
  await act(async () => fixture.ready!.goTo(origin));
  expect(pane.scrollTop).toBeCloseTo(400);
  expect(fixture.ready!.isNear?.(origin)).toBe(true);
});

it("renders an incoming paragraph while the subscription remains open", async () => {
  await click("对照");
  const block = fixture.translations[0];
  await act(async () =>
    fixture.push!({
      event: "snapshot",
      data: [{ ...block, status: "pending", target: "" }],
    }),
  );
  expect(host.textContent).toContain("翻译中");
  expect(host.textContent).not.toContain("优先翻译");
  await act(async () => fixture.push!({ event: "translation", data: block }));
  await act(async () => {
    await new Promise(requestAnimationFrame);
  });
  expect(host.textContent).toContain("第一句。");
  expect(fixture.signal!.aborted).toBe(false);
});

it("links block hover in both directions and clears it without changing sentence selections", async () => {
  await click("对照");
  await act(async () =>
    fixture.events!.blockHover?.({
      id: "p1-b1",
    } as import("@neoread/core").PDFBlock),
  );
  const block = host.querySelector<HTMLElement>('[data-reader-row="p1-b1"]')!;
  expect(block.hasAttribute("data-hovered")).toBe(true);
  await act(async () => fixture.events!.blockHover?.(null));
  expect(block.hasAttribute("data-hovered")).toBe(false);
  await act(async () =>
    block.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })),
  );
  expect(adapter.hoverBlock).toHaveBeenLastCalledWith("p1-b1");
  expect(block.hasAttribute("data-hovered")).toBe(true);
  await act(async () =>
    block.dispatchEvent(
      new MouseEvent("pointerout", { bubbles: true, relatedTarget: host }),
    ),
  );
  expect(block.hasAttribute("data-hovered")).toBe(true);
  await waitHold();
  expect(adapter.hoverBlock).toHaveBeenLastCalledWith(null);
  expect(block.hasAttribute("data-hovered")).toBe(false);
  expect(adapter.clearSelection).not.toHaveBeenCalled();
  await act(async () =>
    block.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })),
  );
  await click("原文");
  expect(adapter.hoverBlock).toHaveBeenLastCalledWith(null);
});

it("keeps the translation toolbar while the pointer moves onto it", async () => {
  await click("对照");
  const block = host.querySelector<HTMLElement>('[data-reader-row="p1-b1"]')!;
  await act(async () =>
    block.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })),
  );
  const toolbar = block.querySelector<HTMLElement>(".block-actions")!;
  expect(toolbar).not.toBeNull();
  // The toolbar renders in its own React root, so React reports this move as
  // leaving the paragraph and the pane.
  await act(async () =>
    block.dispatchEvent(
      new MouseEvent("pointerout", { bubbles: true, relatedTarget: toolbar }),
    ),
  );
  expect(block.hasAttribute("data-hovered")).toBe(true);
  expect(toolbar.isConnected).toBe(true);
  const pane = block.closest<HTMLElement>(".translation-document")!;
  const leaveToolbar = () =>
    act(async () =>
      toolbar.dispatchEvent(
        new MouseEvent("pointerout", { bubbles: true, relatedTarget: pane }),
      ),
    );
  // Crossing a gap and coming back within the hold keeps the toolbar.
  await leaveToolbar();
  expect(toolbar.isConnected).toBe(true);
  await act(async () =>
    toolbar.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })),
  );
  await waitHold();
  expect(toolbar.isConnected).toBe(true);
  await leaveToolbar();
  await waitHold();
  expect(block.hasAttribute("data-hovered")).toBe(false);
  expect(toolbar.isConnected).toBe(false);
});

const waitHold = () =>
  act(() => new Promise((resolve) => setTimeout(resolve, blockActionsHold)));

it("supports explicit block focus in source and parallel modes", async () => {
  expect(adapter.focusBlock).not.toHaveBeenCalled();
  await act(async () =>
    fixture.events!.blockFocus?.({
      id: "p1-b1",
      page: 1,
      bounds: { x: 0, y: 0 },
    } as PDFBlock),
  );
  expect(adapter.focusBlock).toHaveBeenLastCalledWith("p1-b1", "source");
  await click("对照");
  await act(async () =>
    fixture.events!.blockFocus?.({
      id: "p1-b1",
      page: 1,
      bounds: { x: 0, y: 0 },
    } as PDFBlock),
  );
  expect(adapter.focusBlock).toHaveBeenLastCalledWith("p1-b1", "parallel");
});

it("ignores paragraph clicks when click focus is off", async () => {
  await renderView({ ...defaultTheme, blockFocus: false });
  vi.mocked(adapter.focusBlock!).mockClear();
  await act(async () =>
    fixture.events!.blockFocus?.({
      id: "p1-b1",
      page: 1,
      bounds: { x: 0, y: 0 },
    } as PDFBlock),
  );
  expect(adapter.focusBlock).not.toHaveBeenCalled();
});

it("focuses the paragraph containing a saved annotation like clicking it", async () => {
  await renderView(defaultTheme, [
    {
      id: "p1-b2",
      page: 1,
      label: "text",
      text: "Lower paragraph.",
      bounds: { x: 0.1, y: 0.55, width: 0.3, height: 0.2 },
    },
  ]);
  // Source selections store only rects; the page origin must not win.
  await act(async () =>
    fixture.ready!.focusLocation?.({
      type: "pdf",
      page: 1,
      quote: "Lower",
      rects: [{ x: 0.12, y: 0.6, width: 0.1, height: 0.02 }],
    }),
  );
  expect(adapter.focusBlock).toHaveBeenLastCalledWith("p1-b2", "source");
  await click("对照");
  await act(async () =>
    fixture.ready!.focusLocation?.({
      type: "pdf",
      page: 1,
      translation: {
        ranges: [
          {
            blockId: "p1-b1",
            sourceHash: "hash",
            start: 0,
            end: 3,
            quote: "第一句",
          },
        ],
      },
    }),
  );
  expect(adapter.focusBlock).toHaveBeenLastCalledWith("p1-b1", "parallel");
});

it("can disable automatic original centering while reading the translation", async () => {
  await click("对照");
  vi.mocked(adapter.focusBlock!).mockClear();
  const centerButton = host.querySelector<HTMLButtonElement>(
    '[aria-label="关闭同步滚动"]',
  )!;
  expect(centerButton.getAttribute("aria-pressed")).toBe("true");
  await act(async () => centerButton.click());
  expect(
    host
      .querySelector('[aria-label="开启同步滚动"]')
      ?.getAttribute("aria-pressed"),
  ).toBe("false");
  const pane = host.querySelector<HTMLElement>(".translation-document")!;
  const block = pane.querySelector<HTMLElement>("[data-reader-row]")!;
  pane.getBoundingClientRect = () => new DOMRect(0, 0, 600, 600);
  block.getBoundingClientRect = () => new DOMRect(0, 80, 600, 400);
  await act(async () =>
    fixture.events!.readingAnchor?.({ blockId: "p1-b1", fraction: 0.5 }),
  );
  expect(pane.scrollTop).toBe(0);
  expect(host.querySelector("[data-focused]")).toBeNull();
  await act(async () => {
    pane.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 100 }));
    pane.dispatchEvent(new Event("scroll", { bubbles: true }));
    await new Promise(requestAnimationFrame);
  });
  expect(adapter.followBlock).not.toHaveBeenCalled();
  await act(async () => {
    host
      .querySelector<HTMLButtonElement>('[aria-label="开启同步滚动"]')!
      .click();
  });
  await act(async () => {
    pane.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 20 }));
    pane.dispatchEvent(new Event("scroll", { bubbles: true }));
    await new Promise(requestAnimationFrame);
  });
  expect(adapter.followBlock).toHaveBeenLastCalledWith({
    blockId: "p1-b1",
    fraction: 0.55,
  });
  await act(async () => {
    host
      .querySelector<HTMLButtonElement>('[aria-label="关闭同步滚动"]')!
      .click();
  });
  const translatedBlock = host.querySelector<HTMLElement>("[data-reader-row]")!;
  await act(async () => {
    translatedBlock.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
  });
  expect(adapter.focusBlock).toHaveBeenLastCalledWith("p1-b1", "parallel");
});

it.each(["重排", "对照", "译文"])(
  "coalesces %s scroll bursts and measures the latest paragraph layout",
  async (label) => {
    await click(label);
    const { pane } = translationGeometry();
    const block = pane.querySelector<HTMLElement>("section")!;
    let height = 200;
    const measure = vi.fn(
      () => new DOMRect(40, 600 - pane.scrollTop, 520, height),
    );
    block.getBoundingClientRect = measure;
    const layout = () => {
      rowResizes.get(block)!();
      const body = block.querySelector<HTMLElement>(".translation-body")!;
      expect(body.style.contentVisibility || "").toBe("");
    };
    layout();
    const burst = async (top: number) => {
      events.location.mockClear();
      measure.mockClear();
      fixture.renderMarkdown.mockClear();
      vi.mocked(adapter.followBlock!).mockClear();
      await act(async () => {
        for (let i = 0; i < 20; i++) {
          pane.dispatchEvent(
            new WheelEvent("wheel", { bubbles: true, deltaY: 1 }),
          );
          pane.scrollTop = top + i - 19;
          pane.dispatchEvent(new Event("scroll"));
        }
        expect(measure).not.toHaveBeenCalled();
        await new Promise(requestAnimationFrame);
      });
      expect(measure).not.toHaveBeenCalled();
      expect(fixture.renderMarkdown).not.toHaveBeenCalled();
      expect(events.location).toHaveBeenCalledTimes(1);
      expect(adapter.followBlock).toHaveBeenCalledTimes(
        label === "对照" ? 1 : 0,
      );
      return events.location.mock.calls[0][0].y;
    };
    expect(await burst(400)).toBeCloseTo(0.35);
    // A resize or a streamed translation changes height without replacing the row.
    height = 400;
    layout();
    expect(await burst(400)).toBeCloseTo(0.275);
    expect(fixture.mounts).toBe(1);
    expect(pane.querySelector("section")).toBe(block);
  },
);

function translationGeometry(height = 200) {
  const pane = host.querySelector<HTMLElement>(".translation-document")!;
  const block = pane.querySelector<HTMLElement>("[data-reader-row]")!;
  Object.defineProperties(pane, {
    clientWidth: { value: 600, configurable: true },
    clientHeight: { value: 600, configurable: true },
    scrollHeight: { value: 2400, configurable: true },
  });
  pane.getBoundingClientRect = () => new DOMRect(0, 0, 600, 600);
  block.parentElement!.parentElement!.getBoundingClientRect = () =>
    new DOMRect(0, 600 - pane.scrollTop, 600, 2400);
  block.getBoundingClientRect = () =>
    new DOMRect(40, 600 - pane.scrollTop, 520, height);
  return { pane, block };
}
it("follows only the final cached anchor when scrollend precedes every PDF frame", async () => {
  await click("对照");
  const { pane, block } = translationGeometry();
  const source = host.querySelector<HTMLElement>(".translation-source")!;
  rowResizes.get(block)!();
  const measure = vi.spyOn(block, "getBoundingClientRect");
  vi.useFakeTimers();
  try {
    await act(async () => {
      source.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
      pane.scrollTop = 100;
      for (let i = 1; i <= 8; i++) {
        source.dispatchEvent(new Event("scroll"));
        source.dispatchEvent(new Event("scrollend"));
        fixture.events!.readingAnchor?.({ blockId: "p1-b1", fraction: i / 10 });
        await vi.advanceTimersByTimeAsync(16);
        expect(pane.scrollTop).toBe(100);
      }
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(pane.scrollTop).toBe(460);
    expect(measure).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
it.each([false, true])(
  "lets either scrollbar lead without wheel input or follower feedback (swapped: %s)",
  async (swapped) => {
    await click("对照");
    if (swapped) await click("交换原文和译文");
    const { pane } = translationGeometry();
    const source = host.querySelector<HTMLElement>(".translation-source")!;
    await act(async () => {
      pane.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
      );
      pane.scrollTop = 400;
      pane.dispatchEvent(new Event("scroll", { bubbles: true }));
      await new Promise(requestAnimationFrame);
    });
    // Follow while holding the translation thumb, before pointerup.
    expect(adapter.followBlock).toHaveBeenLastCalledWith({
      blockId: "p1-b1",
      fraction: 0.5,
    });
    vi.mocked(adapter.followBlock!).mockClear();
    await act(async () => {
      window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
      source.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
      );
      source.dispatchEvent(new Event("scroll"));
      fixture.events!.readingAnchor?.({ blockId: "p1-b1", fraction: 0.75 });
      await new Promise(requestAnimationFrame);
      expect(pane.scrollTop).toBe(400);
      source.dispatchEvent(new Event("scroll"));
      fixture.events!.readingAnchor?.({ blockId: "p1-b1", fraction: 0.25 });
      expect(pane.scrollTop).toBe(400);
      // At the scroll limit another wheel tick need not move the viewport.
      source.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
      source.dispatchEvent(new Event("scrollend"));
    });
    await vi.waitFor(() => expect(pane.scrollTop).toBeCloseTo(350));
    await act(async () => {
      pane.dispatchEvent(new Event("scroll", { bubbles: true }));
      await new Promise(requestAnimationFrame);
    });
    expect(adapter.followBlock).not.toHaveBeenCalled();
    await click("关闭同步滚动");
    await act(async () => {
      pane.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
      );
      pane.scrollTop = 500;
      pane.dispatchEvent(new Event("scroll", { bubbles: true }));
      await new Promise(requestAnimationFrame);
    });
    expect(adapter.followBlock).not.toHaveBeenCalled();
  },
);
it("smoothly centers clicked translation blocks and follows their original without scroll feedback", async () => {
  await click("对照");
  const { pane, block } = translationGeometry();
  vi.useFakeTimers();
  try {
    await act(async () => block.click());
    expect(pane.scrollTop).toBe(0);
    expect(block.hasAttribute("data-focused")).toBe(true);
    expect(adapter.focusBlock).toHaveBeenLastCalledWith("p1-b1", "parallel");
    const calls = vi.mocked(adapter.focusBlock!).mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120);
    });
    expect(pane.scrollTop).toBeGreaterThan(0);
    expect(pane.scrollTop).toBeLessThan(400);
    await act(async () => {
      pane.dispatchEvent(new Event("scroll", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(pane.scrollTop).toBe(400);
    expect(block.hasAttribute("data-focused")).toBe(false);
    expect(adapter.focusBlock).toHaveBeenCalledTimes(calls);
    expect(adapter.followBlock).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
it("top-aligns tall translation blocks and cancels their motion when the user scrolls", async () => {
  await click("译文");
  const { pane, block } = translationGeometry(800);
  vi.useFakeTimers();
  try {
    await act(async () => block.click());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(pane.scrollTop).toBe(600);
    expect(adapter.followBlock).not.toHaveBeenCalled();
    pane.scrollTop = 0;
    await act(async () => block.click());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(96);
    });
    await act(async () =>
      pane.dispatchEvent(
        new WheelEvent("wheel", { bubbles: true, deltaY: 30 }),
      ),
    );
    pane.scrollTop = 75;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(pane.scrollTop).toBe(75);
  } finally {
    vi.useRealTimers();
  }
});
it("does not treat drags, native selections or interactive controls as block navigation", async () => {
  await click("对照");
  const { pane, block } = translationGeometry();
  await act(async () => {
    block.dispatchEvent(
      new MouseEvent("pointerdown", {
        bubbles: true,
        clientX: 10,
        clientY: 10,
      }),
    );
    block.dispatchEvent(
      new MouseEvent("pointerup", { bubbles: true, clientX: 40, clientY: 40 }),
    );
    block.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        clientX: 40,
        clientY: 40,
        detail: 1,
      }),
    );
  });
  const button = document.createElement("button");
  block.append(button);
  await act(async () => button.click());
  const range = document.createRange();
  range.selectNodeContents(block.querySelector("p")!);
  window.getSelection()!.addRange(range);
  await act(async () => block.click());
  expect(adapter.followBlock).not.toHaveBeenCalled();
  expect(pane.scrollTop).toBe(0);
});

it.each(["译文", "重排"])(
  "opens a loaded chart in %s without focusing its paragraph",
  async (mode) => {
    await renderView(defaultTheme, [
      {
        id: "p1-image",
        page: 1,
        label: "chart",
        text: "",
        image: "figure.png",
        bounds: { x: 0.1, y: 0.2, width: 0.4, height: 0.2 },
      },
    ]);
    await click(mode);
    const row = host.querySelector('[data-reader-row="p1-image"]')!;
    const image = row.querySelector("img")!;
    const button = image.closest("button")!;
    expect(button.disabled).toBe(true);
    await act(async () => {
      image.dispatchEvent(new Event("load"));
    });
    await act(async () => image.click());
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.querySelector("img")!.src).toBe(image.src);
    expect(row.hasAttribute("data-focused")).toBe(false);
    expect(adapter.focusBlock).not.toHaveBeenCalled();
  },
);

it("replaces an unfinished click with image row focus and does not re-highlight on scroll", async () => {
  await renderView(defaultTheme, [
    {
      id: "p1-image",
      page: 1,
      label: "chart",
      text: "",
      image: "figure.png",
      bounds: { x: 0.55, y: 0.4, width: 0.3, height: 0.2 },
    },
  ]);
  await click("对照");
  const { pane, block } = translationGeometry();
  const image = pane.querySelector<HTMLElement>(
    '[data-reader-row="p1-image"]',
  )!;
  image.getBoundingClientRect = () =>
    new DOMRect(40, 1000 - pane.scrollTop, 520, 200);
  vi.useFakeTimers();
  try {
    await act(async () => block.click());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(96);
    });
    const before = pane.scrollTop;
    await act(async () => image.click());
    expect(pane.scrollTop).toBe(before);
    expect(block.hasAttribute("data-focused")).toBe(false);
    expect(image.hasAttribute("data-focused")).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(pane.scrollTop).toBe(800);
    expect(adapter.focusBlock).toHaveBeenLastCalledWith("p1-image", "parallel");
    await act(async () => {
      host
        .querySelector(".translation-source")!
        .dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 1 }));
      fixture.events!.readingAnchor?.({ blockId: "p1-b1", fraction: 0.5 });
    });
    expect(block.hasAttribute("data-focused")).toBe(false);
    expect(image.hasAttribute("data-focused")).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});
it("does not focus during manual scrolling and cancels keyboard focus when the pane closes", async () => {
  await click("译文");
  const { pane, block } = translationGeometry();
  vi.useFakeTimers();
  try {
    await act(async () => {
      pane.dispatchEvent(
        new WheelEvent("wheel", { bubbles: true, deltaY: 30 }),
      );
      pane.dispatchEvent(new Event("scroll", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(32);
    });
    expect(block.hasAttribute("data-focused")).toBe(false);
    await act(async () =>
      block.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      ),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(96);
    });
    expect(pane.scrollTop).toBeGreaterThan(0);
    const top = pane.scrollTop;
    await click("原文");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(pane.scrollTop).toBe(top);
    expect(host.querySelector(".translation-document")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("centers both panels from a source click and recalculates a focused translation after resizing", async () => {
  await click("对照");
  const { pane, block } = translationGeometry(800);
  let width = 600,
    height = 600,
    blockHeight = 800;
  Object.defineProperties(pane, {
    clientWidth: { get: () => width, configurable: true },
    clientHeight: { get: () => height, configurable: true },
    scrollWidth: { value: 1600, configurable: true },
  });
  pane.getBoundingClientRect = () => new DOMRect(50, 20, width, height);
  block.getBoundingClientRect = () =>
    new DOMRect(150 - pane.scrollLeft, 620 - pane.scrollTop, 400, blockHeight);
  const sourceBlock = {
    id: "p1-b1",
    page: 1,
    bounds: { x: 0.1, y: 0.2, width: 0.4, height: 0.1 },
  } as PDFBlock;
  vi.useFakeTimers();
  try {
    await act(async () => fixture.events!.blockFocus?.(sourceBlock));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(pane.scrollTop).toBe(600); // tall translation top, independent of short original
    expect(adapter.focusBlock).toHaveBeenLastCalledWith("p1-b1", "parallel");
    await act(async () => {
      fixture.events!.readingAnchor?.({ blockId: "p1-b1", fraction: 0.5 });
      pane.dispatchEvent(new Event("scroll"));
      await vi.advanceTimersByTimeAsync(32);
    });
    expect(pane.scrollTop).toBe(600); // late programmatic events cannot recenter it
    width = 400;
    height = 500;
    blockHeight = 200;
    await act(async () => block.click());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(pane.scrollTop).toBe(450);
    expect(pane.scrollLeft).toBe(100);
    expect(adapter.focusBlock).toHaveBeenCalledTimes(2);
    expect(adapter.followBlock).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it.each([false, true])(
  "restores the reading anchor after the translation pane expands without passage focus (reduced motion: %s)",
  async (reduced) => {
    useReaderStore.getState().setTheme({ reducedMotion: reduced });
    await renderView(defaultTheme, [
      {
        id: "p1-b2",
        page: 1,
        label: "text",
        text: "Middle paragraph.",
        bounds: { x: 0.1, y: 0.55, width: 0.3, height: 0.1 },
      },
    ]);
    await act(async () =>
      fixture.events!.readingAnchor?.({ blockId: "p1-b2", fraction: 0.5 }),
    );
    // The resizable pane starts collapsed. Text wraps until its new width commits.
    let expanded = false,
      top = 0;
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("translation-document"))
          return new DOMRect(600, 0, expanded ? 600 : 0, 600);
        if (this.dataset.readerRow)
          return new DOMRect(
            640,
            (this.dataset.readerRow === "p1-b2"
              ? expanded
                ? 1000
                : 6000
              : 300) - top,
            expanded ? 520 : 1,
            expanded ? 200 : 5700,
          );
        return originalRect.call(this);
      });
    const height = vi
      .spyOn(HTMLElement.prototype, "clientHeight", "get")
      .mockReturnValue(600);
    const width = vi
      .spyOn(HTMLElement.prototype, "clientWidth", "get")
      .mockImplementation(() => (expanded ? 600 : 0));
    const scrollHeight = vi
      .spyOn(HTMLElement.prototype, "scrollHeight", "get")
      .mockImplementation(() => (expanded ? 2400 : 12000));
    const scroll = vi
      .spyOn(HTMLElement.prototype, "scrollTop", "get")
      .mockImplementation(() => top);
    const setScroll = vi
      .spyOn(HTMLElement.prototype, "scrollTop", "set")
      .mockImplementation((value) => {
        top = Math.max(0, Math.min(value, expanded ? 1800 : 11400));
      });
    vi.useFakeTimers();
    try {
      await click("对照");
      expanded = true;
      await act(async () =>
        fixture.events!.readingAnchor?.({ blockId: "p1-b1", fraction: 0 }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(600);
      });
      expect(adapter.focusBlock).not.toHaveBeenCalled();
      expect(top).toBe(800);
      expect(adapter.followBlock).toHaveBeenCalledWith({
        blockId: "p1-b2",
        fraction: 0.5,
      });
    } finally {
      vi.useRealTimers();
      for (const spy of [rect, height, width, scrollHeight, scroll, setScroll])
        spy.mockRestore();
    }
  },
);

it.each(["mode", "wheel"])(
  "cancels stale mode fitting on fresh %s input",
  async (action) => {
    await act(async () =>
      fixture.events!.readingAnchor?.({ blockId: "p1-b1", fraction: 0.5 }),
    );
    vi.useFakeTimers();
    try {
      await click("对照");
      expect(adapter.focusBlock).not.toHaveBeenCalled();
      if (action === "mode") await click("原文");
      else
        await act(async () =>
          host
            .querySelector(".translation-source")!
            .dispatchEvent(
              new WheelEvent("wheel", { bubbles: true, deltaY: 50 }),
            ),
        );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(600);
      });
      expect(adapter.focusBlock).not.toHaveBeenCalled();
      expect(adapter.setTheme).toHaveBeenCalledTimes(action === "mode" ? 1 : 0);
    } finally {
      vi.useRealTimers();
    }
  },
);

it("disables source following and smoothly resynchronizes from the source when enabled", async () => {
  await click("对照");
  const { pane } = translationGeometry();
  await click("关闭同步滚动");
  await act(async () =>
    fixture.events!.readingAnchor?.({ blockId: "p1-b1", fraction: 0.5 }),
  );
  expect(pane.scrollTop).toBe(0);
  vi.useFakeTimers();
  try {
    await click("开启同步滚动");
    expect(pane.scrollTop).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(96);
    });
    expect(pane.scrollTop).toBeGreaterThan(0);
    expect(pane.scrollTop).toBeLessThan(400);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(pane.scrollTop).toBe(400);
  } finally {
    vi.useRealTimers();
  }
});

it("disables translation following and resynchronizes from the last manually scrolled translation", async () => {
  await click("对照");
  const { pane } = translationGeometry();
  await click("关闭同步滚动");
  vi.mocked(adapter.followBlock!).mockClear();
  vi.useFakeTimers();
  try {
    await act(async () => {
      pane.dispatchEvent(
        new WheelEvent("wheel", { bubbles: true, deltaY: 100 }),
      );
      pane.scrollTop = 400;
      pane.dispatchEvent(new Event("scroll", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(32);
    });
    expect(adapter.followBlock).not.toHaveBeenCalled();
    await click("开启同步滚动");
    expect(adapter.followBlock).toHaveBeenLastCalledWith({
      blockId: "p1-b1",
      fraction: 0.5,
    });
    expect(pane.scrollTop).toBe(400);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["原文", "对照"])(
  "keeps annotation and search focus available with sync disabled in %s",
  async (mode) => {
    if (mode === "对照") await click(mode);
    await click("关闭同步滚动");
    vi.mocked(adapter.focusBlock!).mockClear();
    await act(async () => {
      await fixture.ready!.focusLocation?.({
        type: "pdf",
        page: 1,
        x: 0.1,
        y: 0.2,
      });
    });
    expect(adapter.focusBlock).toHaveBeenLastCalledWith(
      "p1-b1",
      mode === "原文" ? "source" : "parallel",
    );
    expect(
      host
        .querySelector('[aria-label="开启同步滚动"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("false");
  },
);

it("focuses the image from a translated figure reference even with sync disabled", async () => {
  fixture.translations[0].target = "如图三";
  await renderView(defaultTheme, [
    {
      id: "figure-3",
      page: 2,
      label: "image",
      text: "",
      caption: "Figure 3. Result",
      image: "figure.png",
      bounds: { x: 0.1, y: 0.1, width: 0.5, height: 0.3 },
    },
  ]);
  await click("对照");
  await click("关闭同步滚动");
  vi.mocked(adapter.focusBlock!).mockClear();
  await act(async () =>
    host
      .querySelector<HTMLAnchorElement>("[data-translation-block] a")!
      .click(),
  );
  expect(adapter.focusBlock).toHaveBeenCalledExactlyOnceWith(
    "figure-3",
    "parallel",
  );
  expect(adapter.goTo).not.toHaveBeenCalled();
});

it("paints search and annotation jump feedback after focusing the source", async () => {
  const location = {
    type: "pdf" as const,
    page: 1,
    x: 0.1,
    y: 0.2,
    quote: "target",
  };
  vi.mocked(adapter.flashReference!).mockClear();
  await act(async () => {
    await fixture.ready!.focusLocation?.(location);
  });
  expect(adapter.flashReference).toHaveBeenCalledWith(location, "target");
});

it("paints a jump target on an unparsed page after page navigation", async () => {
  const location = { type: "pdf" as const, page: 2, quote: "unparsed target" };
  vi.mocked(adapter.flashReference!).mockClear();
  await act(async () => {
    await fixture.ready!.focusLocation?.(location);
  });
  expect(adapter.goTo).toHaveBeenCalledWith(location);
  expect(adapter.flashReference).toHaveBeenCalledWith(
    location,
    "unparsed target",
  );
});

it.each(["left", "right"] as const)(
  "lets the PDF viewport adapt to %s sidebar changes without imposing a new block zoom",
  async (closed) => {
    await click("对照");
    vi.mocked(adapter.focusBlock!).mockClear();
    vi.mocked(adapter.goTo).mockClear();
    await renderView(defaultTheme, [], [], {
      left: closed !== "left",
      right: closed !== "right",
    });
    await renderView();
    expect(adapter.focusBlock).not.toHaveBeenCalled();
    expect(adapter.goTo).not.toHaveBeenCalled();
  },
);

it.each(["left", "right"] as const)(
  "keeps an unparsed page in place when the %s sidebar closes",
  async (closed) => {
    await act(async () =>
      fixture.events!.readingAnchor?.({ blockId: "p1-b1", fraction: 0.5 }),
    );
    const source = document.createElement("div");
    source.className = "pdf-container";
    source.innerHTML =
      '<div class="page" data-page-number="1"></div><div class="page" data-page-number="2"></div>';
    host.querySelector(".translation-source")!.append(source);
    vi.spyOn(source, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 600, 600),
    );
    vi.spyOn(
      source.firstElementChild!,
      "getBoundingClientRect",
    ).mockReturnValue(new DOMRect(0, -1000, 600, 1000));
    vi.mocked(adapter.focusBlock!).mockClear();
    vi.mocked(adapter.goTo).mockClear();
    vi.useFakeTimers();
    try {
      await renderView(defaultTheme, [], [], {
        left: closed !== "left",
        right: closed !== "right",
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(adapter.focusBlock).not.toHaveBeenCalled();
      expect(adapter.goTo).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  },
);

it("centers the native selection even with scroll synchronization disabled", async () => {
  const location = {
    type: "pdf" as const,
    page: 1,
    rects: [{ x: 0.1, y: 0.25, width: 0.2, height: 0.02 }],
  };
  await click("对照");
  await click("关闭同步滚动");
  vi.mocked(adapter.focusBlock!).mockClear();
  await act(async () => fixture.ready!.focusLocation!(location));
  expect(adapter.focusBlock).toHaveBeenCalledExactlyOnceWith(
    "p1-b1",
    "parallel",
  );
});

async function renderReflowView(
  theme: ReaderTheme = defaultTheme,
  extraBlocks: PDFBlock[] = [],
  searchResults: SearchResult[] = [],
  sidebarsOpen = { left: true, right: true },
  progress?: Document["progress"],
) {
  await renderView(
    theme,
    extraBlocks,
    searchResults,
    sidebarsOpen,
    progress,
    "reflow",
  );
}
it("offers exactly four controlled modes with bilingual content only in reflow", async () => {
  const tabs = Array.from(host.querySelectorAll('[role="tab"]'));
  expect(tabs.map((tab) => tab.textContent)).toEqual([
    "原文",
    "对照",
    "重排",
    "译文",
  ]);
  await click("重排");
  expect(
    host.querySelector('[role="tab"][aria-selected="true"]')?.textContent,
  ).toBe("重排");
  expect(host.querySelector('[data-reflow-source="p1-b1"]')?.textContent).toBe(
    "First sentence. Second sentence.",
  );
  expect(host.querySelector("[data-translation-block]")?.textContent).toBe(
    "第一句。第二句。",
  );
  expect(host.querySelector('[aria-label="交换原文和译文"]')).toBeNull();
  expect(
    host.querySelector<HTMLButtonElement>('[aria-label="关闭同步滚动"]')!
      .disabled,
  ).toBe(true);
  expect(host.querySelector(".translation-source")?.hasAttribute("inert")).toBe(
    true,
  );
  await click("对照");
  expect(host.querySelector("[data-reflow-block]")).toBeNull();
  expect(host.querySelector(".translation-source")?.hasAttribute("inert")).toBe(
    false,
  );
  await click("译文");
  expect(host.querySelector("[data-reflow-source]")).toBeNull();
  expect(host.querySelectorAll("[data-translation-block]")).toHaveLength(1);
  await click("原文");
  expect(host.querySelector(".translation-document")).toBeNull();
});

it("shows only the parsed source in PDF original mode and retains its anchor across reflow modes", async () => {
  const theme = { ...defaultTheme, sourceReflow: true };
  const later = {
    id: "p2-b1",
    page: 2,
    label: "text",
    text: "Another paragraph.",
    bounds: { x: 0.1, y: 0.2, width: 0.3, height: 0.3 },
  };
  await renderView(theme, [later]);
  const pane = host.querySelector(".translation-document");
  expect(pane?.getAttribute("aria-label")).toBe("PDF 原文");
  expect(pane?.querySelector("[data-reflow-source]")?.textContent).toBe(
    "First sentence. Second sentence.",
  );
  expect(pane?.querySelector("[data-translation-block]")).toBeNull();
  expect(pane?.textContent).not.toMatch(/第一句|翻译此段/);
  expect(host.querySelector(".translation-source")?.hasAttribute("inert")).toBe(
    true,
  );

  await act(async () =>
    fixture.ready!.goTo({ type: "pdf", page: 2, reflowBlockId: later.id }),
  );
  for (const label of ["重排", "原文"]) {
    await click(label);
    expect(host.querySelector(".translation-document")).toBe(pane);
    expect(pane?.querySelector("[data-translation-block]")?.textContent).toBe(
      label === "重排" ? "第一句。第二句。" : undefined,
    );
    expect(events.location).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: 2, reflowBlockId: later.id }),
      expect.any(Number),
    );
  }
  expect(adapter.setTheme).not.toHaveBeenCalled();
  await renderView(defaultTheme, [later]);
  expect(host.querySelector(".translation-document")).toBeNull();
});

const modeLabels = ["原文", "对照", "重排", "译文"];
it.each(
  modeLabels.flatMap((from) =>
    modeLabels.filter((to) => to !== from).map((to) => [from, to]),
  ),
)(
  "keeps the mounted PDF engine when switching from %s to %s",
  async (from, to) => {
    const source = host.querySelector(".translation-source")!.firstElementChild;
    const facade = fixture.ready;
    await click(from);
    await click(to);
    expect(fixture.mounts).toBe(1);
    expect(host.querySelector(".translation-source")!.firstElementChild).toBe(
      source,
    );
    expect(fixture.ready).toBe(facade);
    expect(adapter.destroy).not.toHaveBeenCalled();
  },
);
it.each(["reflow", "source"] as const)(
  "selects reflowed source text as a PDF source mark in %s",
  async (mode) => {
    if (mode === "reflow") await renderReflowView(defaultTheme);
    else await renderView({ ...defaultTheme, sourceReflow: true });
    const sentence = host.querySelector("[data-reflow-source]")!;
    const range = document.createRange();
    range.selectNodeContents(sentence);
    range.setStart(sentence.firstChild!, 16);
    Object.assign(range, {
      getBoundingClientRect: () => new DOMRect(0, 0, 100, 20),
    });
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    await act(async () =>
      sentence.dispatchEvent(new MouseEvent("pointerup", { bubbles: true })),
    );
    expect(events.selection).toHaveBeenLastCalledWith(
      expect.objectContaining({
        text: "Second sentence.",
        location: {
          type: "pdf",
          page: 1,
          quote: "Second sentence.",
          sourceAnchors: [
            expect.objectContaining({
              blockId: "p1-b1",
              source: "Second sentence.",
            }),
          ],
        },
      }),
    );
    expect(fixture.ready!.getSelection()?.location).not.toHaveProperty(
      "translation",
    );
  },
);
it("keeps both sides of a selection spanning reflowed paragraphs", async () => {
  const second: PDFBlock = {
    id: "p1-b2",
    page: 1,
    label: "text",
    text: "Third sentence.",
    bounds: { x: 0.1, y: 0.6, width: 0.3, height: 0.2 },
  };
  fixture.translations.push({
    blockId: second.id,
    sourceHash: "hash2",
    status: "complete",
    target: "第三句。",
  });
  await renderReflowView(defaultTheme, [second]);
  const first = host.querySelector('[data-reflow-source="p1-b1"]')!;
  const last = host.querySelector('[data-reflow-source="p1-b2"]')!;
  const range = document.createRange();
  range.setStart(first.firstChild!, 0);
  range.setEnd(last.firstChild!, 5);
  Object.assign(range, {
    getBoundingClientRect: () => new DOMRect(0, 0, 100, 100),
  });
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  await act(async () =>
    last.dispatchEvent(new MouseEvent("pointerup", { bubbles: true })),
  );
  expect(fixture.ready!.getSelection()?.parts).toMatchObject([
    {
      text: "First sentence. Second sentence.\n\nThird",
      location: { sourceAnchors: [{ blockId: "p1-b1" }, { blockId: "p1-b2" }] },
    },
    {
      text: "第一句。第二句。",
      location: {
        translation: {
          ranges: [{ blockId: "p1-b1", quote: "第一句。第二句。" }],
        },
      },
    },
  ]);
  expect(fixture.ready!.getSelection()?.parts?.[0].location).not.toHaveProperty(
    "translation",
  );
  expect(fixture.ready!.getSelection()?.parts?.[1].location).not.toHaveProperty(
    "sourceAnchors",
  );
  const translated = host.querySelector('[data-translation-block="p1-b1"]')!;
  range.setStart(translated.firstChild!, 0);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  await act(async () =>
    last.dispatchEvent(new MouseEvent("pointerup", { bubbles: true })),
  );
  expect(fixture.ready!.getSelection()?.parts).toMatchObject([
    { text: "Third", location: { sourceAnchors: [{ blockId: "p1-b2" }] } },
    {
      text: "第一句。第二句。",
      location: { translation: { ranges: [{ blockId: "p1-b1" }] } },
    },
  ]);
});
it("offers paragraph actions and focuses reflowed paragraphs unless disabled", async () => {
  const blockAction = vi.fn();
  Object.assign(events, { blockAction });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 300, 40),
  );
  const focus = vi
    .spyOn(ReflowBlockOverlay.prototype, "focus")
    .mockResolvedValue(true);
  try {
    await renderReflowView({ ...defaultTheme, blockFocus: false });
    const sentence = host.querySelector("[data-reflow-source]")!;
    const press = async () => {
      await act(async () => {
        sentence.dispatchEvent(
          new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
        );
        sentence.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
    };
    await act(async () =>
      sentence.dispatchEvent(new MouseEvent("pointermove", { bubbles: true })),
    );
    const copy = host.querySelector<HTMLButtonElement>(
      '[data-block-action="copy"]',
    );
    expect(copy?.getAttribute("aria-label")).toBe("复制此段");
    await act(async () => copy!.click());
    // Reflowed paragraphs copy their source and translation together.
    expect(vi.mocked(copyText)).toHaveBeenCalledWith(expect.any(String));
    // The button itself confirms the copy with a green check.
    await vi.waitFor(() =>
      expect(
        host
          .querySelector('[data-block-action="copy"]')
          ?.getAttribute("aria-label"),
      ).toBe("已复制"),
    );
    expect(blockAction).not.toHaveBeenCalled();
    await act(async () =>
      host
        .querySelector<HTMLButtonElement>('[data-block-action="explain"]')!
        .click(),
    );
    expect(blockAction).toHaveBeenCalledWith(
      expect.objectContaining({ id: "p1-b1" }),
      "explain",
    );
    await press();
    expect(focus).not.toHaveBeenCalled();
    await renderReflowView(defaultTheme);
    await press();
    expect(focus).toHaveBeenCalledWith("p1-b1");
  } finally {
    delete (events as { blockAction?: unknown }).blockAction;
  }
});
it("copies the translation and asks with both sides from the translation pane", async () => {
  const blockAction = vi.fn();
  Object.assign(events, { blockAction });
  try {
    await click("对照");
    const paragraph = host.querySelector<HTMLElement>(
      'section[data-reader-row="p1-b1"]',
    )!;
    await act(async () =>
      paragraph.dispatchEvent(new MouseEvent("pointermove", { bubbles: true })),
    );
    const copy = paragraph.querySelector<HTMLButtonElement>(
      '[data-block-action="copy"]',
    );
    expect(copy).toBeTruthy();
    await act(async () => copy!.click());
    expect(vi.mocked(copyText)).toHaveBeenLastCalledWith("第一句。第二句。");
    expect(blockAction).not.toHaveBeenCalled();
    const explain = paragraph.querySelector<HTMLButtonElement>(
      '[data-block-action="explain"]',
    )!;
    // A press on the toolbar must not dismiss it before its click lands.
    await act(async () =>
      explain.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
      ),
    );
    expect(explain.isConnected).toBe(true);
    await act(async () => explain.click());
    expect(blockAction).toHaveBeenCalledWith(
      expect.objectContaining({ id: "p1-b1" }),
      "explain",
      {
        text: "第一句。第二句。",
        location: expect.objectContaining({
          type: "pdf",
          page: 1,
          translation: expect.objectContaining({
            ranges: [
              expect.objectContaining({
                blockId: "p1-b1",
                sourceHash: "hash",
                wholeBlock: true,
              }),
            ],
          }),
        }),
      },
    );
  } finally {
    delete (events as { blockAction?: unknown }).blockAction;
  }
});
it("copies a PDF paragraph with the formulas its translation restored", async () => {
  const blockAction = vi.fn();
  Object.assign(events, { blockAction });
  try {
    await act(async () =>
      fixture.push!({
        event: "snapshot",
        data: [
          {
            blockId: "p1-b1",
            sourceHash: "hash",
            status: "complete",
            sourceMarkdown: "First $x_1$. Second sentence.",
            target: "第一 $x_1$。第二句。",
          },
        ],
      } as never),
    );
    vi.mocked(copyText).mockClear();
    await act(async () =>
      fixture.events!.blockAction?.(
        {
          id: "p1-b1",
          page: 1,
          label: "text",
          text: "First sentence. Second sentence.",
          bounds: { x: 0.1, y: 0.2, width: 0.3, height: 0.3 },
        },
        "copy",
      ),
    );
    expect(vi.mocked(copyText)).toHaveBeenCalledWith(
      "First $x_1$. Second sentence.",
    );
    expect(blockAction).not.toHaveBeenCalled();
  } finally {
    delete (events as { blockAction?: unknown }).blockAction;
  }
});
it("does not move reflow text when the hidden PDF reports a position", async () => {
  await renderReflowView(defaultTheme);
  const pane = host.querySelector<HTMLElement>(".translation-document")!;
  const block = pane.querySelector<HTMLElement>('[data-reflow-block="p1-b1"]')!;
  pane.getBoundingClientRect = () => new DOMRect(0, 0, 600, 600);
  block.getBoundingClientRect = () =>
    new DOMRect(0, 1500 - pane.scrollTop, 600, 200);
  await act(async () =>
    fixture.events!.readingAnchor?.({ blockId: "p1-b1", fraction: 0 }),
  );
  expect(pane.scrollTop).toBe(0);
});

it("marks a followed chat reference in reflowed text instead of the hidden PDF", async () => {
  await renderReflowView(defaultTheme);
  const highlights = new Map<string, { ranges: Range[] }>();
  vi.stubGlobal("CSS", { escape: (value: string) => value, highlights });
  vi.stubGlobal(
    "Highlight",
    class {
      ranges: Range[];
      constructor(...ranges: Range[]) {
        this.ranges = ranges;
      }
    },
  );
  vi.mocked(adapter.flashReference!).mockClear();
  vi.useFakeTimers();
  try {
    fixture.ready!.flashReference!(
      { type: "pdf", page: 1, x: 0.2, y: 0.35, quote: "Second  sentence." },
      "",
    );
    expect(adapter.flashReference).not.toHaveBeenCalled();
    const [range] = highlights.get("neoread-reference-flash")!.ranges;
    expect(range.toString()).toBe("Second sentence.");
    expect(
      range.startContainer.parentElement?.closest(
        '[data-reflow-source="p1-b1"]',
      ),
    ).not.toBeNull();
    vi.advanceTimersByTime(3000);
    expect(highlights.has("neoread-reference-flash")).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it("restores the saved reflow paragraph after that paragraph arrives", async () => {
  const progress = {
    type: "pdf" as const,
    page: 2,
    reflowPosition: { page: 2, blockId: "p2-b1" },
  };
  await act(async () => root.unmount());
  root = createRoot(host);
  await renderReflowView(defaultTheme, [], [], undefined, progress);
  const pane = host.querySelector<HTMLElement>(".translation-document")!;
  pane.getBoundingClientRect = () => new DOMRect(0, 0, 600, 600);
  const rect = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      return this.dataset.reflowBlock === "p2-b1"
        ? new DOMRect(0, 1500 - pane.scrollTop, 600, 200)
        : new DOMRect(0, 0, 600, 600);
    });
  try {
    await act(async () =>
      fixture.events!.readingAnchor?.({ blockId: "p1-b1", fraction: 0 }),
    );
    expect(pane.scrollTop).toBe(0);
    await renderReflowView(
      defaultTheme,
      [
        {
          id: "p2-b1",
          page: 2,
          label: "text",
          text: "Later paragraph",
          bounds: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
        },
      ],
      [],
      undefined,
      progress,
    );
    expect(pane.scrollTop).toBeCloseTo(1300);
  } finally {
    rect.mockRestore();
  }
});

it("saves the visible reflow paragraph when the reader scrolls", async () => {
  await renderReflowView(defaultTheme);
  const pane = host.querySelector<HTMLElement>(".translation-document")!;
  const block = pane.querySelector<HTMLElement>('[data-reflow-block="p1-b1"]')!;
  pane.getBoundingClientRect = () => new DOMRect(0, 0, 600, 600);
  block.getBoundingClientRect = () => new DOMRect(0, 80, 600, 400);
  events.location.mockClear();
  await act(async () => {
    pane.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 100 }));
    pane.dispatchEvent(new Event("scroll", { bubbles: true }));
    await new Promise(requestAnimationFrame);
  });
  expect(events.location).toHaveBeenCalledWith(
    expect.objectContaining({ type: "pdf", page: 1, reflowBlockId: "p1-b1" }),
    expect.any(Number),
  );
});

it("returns to the latest reflow paragraph after switching modes or tabs", async () => {
  const later = {
    id: "p1-b2",
    page: 1,
    label: "text",
    text: "Later",
    bounds: { x: 0.1, y: 0.7, width: 0.3, height: 0.1 },
  };
  const progress = {
    type: "pdf" as const,
    page: 1,
    reflowPosition: { page: 1, blockId: "p1-b1" },
  };
  await act(async () => root.unmount());
  root = createRoot(host);
  await renderReflowView(defaultTheme, [later], [], undefined, progress);
  const pane = host.querySelector<HTMLElement>(".translation-document")!;
  pane.getBoundingClientRect = () => new DOMRect(0, 0, 600, 600);
  const node = pane.querySelector<HTMLElement>('[data-reflow-block="p1-b2"]')!;
  node.getBoundingClientRect = () =>
    new DOMRect(0, 1200 - pane.scrollTop, 600, 200);
  vi.mocked(adapter.goTo).mockClear();
  await act(async () =>
    fixture.ready!.goTo({ type: "pdf", page: 1, reflowBlockId: "p1-b2" }),
  );
  expect(pane.scrollTop).toBe(900);
  expect(adapter.goTo).not.toHaveBeenCalled();
  await renderView(defaultTheme, [later], [], undefined, progress);
  await click("原文");
  const rect = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("translation-document"))
        return new DOMRect(0, 0, 600, 600);
      if (this.dataset.reflowBlock === "p1-b2")
        return new DOMRect(
          0,
          1200 -
            (this.closest<HTMLElement>(".translation-document")?.scrollTop ??
              0),
          600,
          200,
        );
      return new DOMRect(0, 0, 600, 200);
    });
  try {
    await renderReflowView(defaultTheme, [later], [], undefined, progress);
    const restored = host.querySelector<HTMLElement>(".translation-document")!;
    await act(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
    });
    expect(restored.scrollTop).toBe(900);
  } finally {
    rect.mockRestore();
  }
  expect(events.location).toHaveBeenCalledWith(
    expect.objectContaining({ reflowBlockId: "p1-b2" }),
    expect.any(Number),
  );
});

it.each(["原文", "对照", "译文"])(
  "centers the latest reflow paragraph in %s even with continuous sync disabled",
  async (destination) => {
    const later = {
      id: "p1-b2",
      page: 1,
      label: "text",
      text: "Later",
      bounds: { x: 0.1, y: 0.7, width: 0.3, height: 0.1 },
    };
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("translation-document"))
          return new DOMRect(0, 0, 600, 600);
        const id = this.dataset.reflowBlock ?? this.dataset.readerRow;
        if (id)
          return new DOMRect(
            0,
            (id === "p1-b1" ? 700 : 1500) -
              (this.closest<HTMLElement>(".translation-document")?.scrollTop ??
                0),
            600,
            200,
          );
        return new DOMRect(0, 0, 600, 200);
      });
    try {
      await renderView(defaultTheme, [later]);
      await click("关闭同步滚动");
      await act(async () =>
        fixture.events!.readingAnchor?.({ blockId: "p1-b1", fraction: 0.2 }),
      );
      await click("重排");
      await act(async () =>
        fixture.ready!.goTo({ type: "pdf", page: 1, reflowBlockId: "p1-b2" }),
      );
      await click(destination);
      if (destination !== "译文")
        expect(adapter.followBlock).toHaveBeenLastCalledWith({
          blockId: "p1-b2",
          fraction: 0,
        });
      if (destination !== "原文")
        expect(
          host.querySelector<HTMLElement>(".translation-document")!.scrollTop,
        ).toBe(1200);
      const button = host.querySelector<HTMLButtonElement>(
        '[aria-label="开启同步滚动"]',
      )!;
      expect(button.disabled).toBe(false);
      expect(button.getAttribute("aria-pressed")).toBe("false");
    } finally {
      rect.mockRestore();
    }
  },
);

it("seeds first reflow entry from the current original paragraph and centers it", async () => {
  const later = {
    id: "p4-b1",
    page: 4,
    label: "text",
    text: "Later",
    bounds: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
  };
  await renderView(defaultTheme, [later]);
  await act(async () =>
    fixture.events!.readingAnchor?.({ blockId: later.id, fraction: 0.5 }),
  );
  await click("重排");
  expect(fixture.ready!.getLocation()).toMatchObject({
    type: "pdf",
    page: 4,
    reflowBlockId: "p4-b1",
  });
  await click("对照");
  expect(adapter.followBlock).toHaveBeenLastCalledWith({
    blockId: "p4-b1",
    fraction: 0.5,
  });
});

it("waits for the current original paragraph on first reflow entry instead of resetting to the first page", async () => {
  await act(async () =>
    fixture.events!.readingAnchor?.({ blockId: "p4-b1", fraction: 0.25 }),
  );
  await click("重排");
  const pane = host.querySelector<HTMLElement>(".translation-document")!;
  const rect = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      if (this.dataset.reflowBlock === "p4-b1")
        return new DOMRect(0, 1500 - pane.scrollTop, 600, 200);
      return new DOMRect(0, 0, 600, 600);
    });
  try {
    await renderView(defaultTheme, [
      {
        id: "p4-b1",
        page: 4,
        label: "text",
        text: "Later paragraph.",
        bounds: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
      },
    ]);
    expect(pane.scrollTop).toBe(1250);
    expect(fixture.ready!.getLocation()).toMatchObject({
      type: "pdf",
      page: 4,
      reflowBlockId: "p4-b1",
    });
  } finally {
    rect.mockRestore();
  }
});

it("cancels stale fitting and scroll reporting during rapid four-mode switches", async () => {
  await act(async () =>
    fixture.events!.readingAnchor?.({ blockId: "p1-b1", fraction: 0.5 }),
  );
  vi.useFakeTimers();
  try {
    await click("对照");
    const pane = host.querySelector<HTMLElement>(".translation-document")!;
    await act(async () =>
      pane.dispatchEvent(new Event("scroll", { bubbles: true })),
    );
    events.location.mockClear();
    await click("重排");
    await click("对照");
    await click("译文");
    await click("原文");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(adapter.setTheme).toHaveBeenCalledTimes(1);
    expect(adapter.followBlock).toHaveBeenCalledExactlyOnceWith({
      blockId: "p1-b1",
      fraction: 0.5,
    });
    expect(events.location).toHaveBeenLastCalledWith(
      expect.objectContaining({
        page: 1,
        x: 0.1,
        y: 0.35,
        reflowPosition: { page: 1, blockId: "p1-b1" },
      }),
      expect.any(Number),
    );
    expect(
      host.querySelector('[role="tab"][aria-selected="true"]')?.textContent,
    ).toBe("原文");
    expect(fixture.mounts).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});

it("captures an outgoing reflow scroll before its animation frame and centers that paragraph in source", async () => {
  const later: PDFBlock = {
    id: "p3-b1",
    page: 3,
    label: "text",
    text: "Latest paragraph.",
    bounds: { x: 0.15, y: 0.4, width: 0.5, height: 0.2 },
  };
  await renderView(defaultTheme, [later]);
  await act(async () =>
    fixture.events!.readingAnchor?.({ blockId: "p1-b1", fraction: 0.1 }),
  );
  await click("重排");
  const pane = host.querySelector<HTMLElement>(".translation-document")!;
  pane.getBoundingClientRect = () => new DOMRect(0, 0, 600, 600);
  pane.querySelector<HTMLElement>(
    '[data-reflow-block="p1-b1"]',
  )!.getBoundingClientRect = () => new DOMRect(0, -400, 600, 200);
  pane.querySelector<HTMLElement>(
    '[data-reflow-block="p3-b1"]',
  )!.getBoundingClientRect = () => new DOMRect(0, 250, 600, 200);
  vi.mocked(adapter.restoreSourceZoom!).mockReturnValueOnce(false);
  await act(async () => {
    pane.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 100 }));
    pane.dispatchEvent(new Event("scroll", { bubbles: true }));
    Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find((button) => button.textContent === "原文")!
      .click();
  });
  await act(async () => {
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  });
  expect(adapter.restoreSourceZoom).toHaveBeenCalledWith("paragraph");
  expect(adapter.followBlock).toHaveBeenLastCalledWith({
    blockId: later.id,
    fraction: 0.25,
  });
  expect(events.location).toHaveBeenLastCalledWith(
    expect.objectContaining({
      page: 3,
      x: 0.15,
      y: 0.45,
      reflowPosition: { page: 3, blockId: later.id },
    }),
    expect.any(Number),
  );
});

it("ignores a legacy reflow history on a different page from canonical progress", async () => {
  await act(async () => root.unmount());
  root = createRoot(host);
  await renderView(
    defaultTheme,
    [
      {
        id: "p2-b1",
        page: 2,
        label: "text",
        text: "Old reflow history.",
        bounds: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
      },
    ],
    [],
    undefined,
    {
      type: "pdf",
      page: 1,
      x: 0.1,
      y: 0.3,
      reflowPosition: { page: 2, blockId: "p2-b1" },
    },
  );
  await click("重排");
  expect(fixture.ready!.getLocation()).toMatchObject({
    page: 1,
    reflowBlockId: "p1-b1",
    reflowPosition: { page: 1, blockId: "p1-b1" },
  });
});

it("keeps the sync button mounted in its portal and remembers the disabled preference", async () => {
  const portal = document.createElement("div");
  host.append(portal);
  await act(async () =>
    root.render(
      <ControlledPDFReadingView
        document={{ id: "doc", type: "pdf" } as Document}
        theme={defaultTheme}
        annotations={[]}
        blocks={[]}
        autoCenterHost={portal}
        events={events}
        onOutlineChange={() => {}}
        onReady={() => {}}
      />,
    ),
  );
  const button = portal.querySelector<HTMLButtonElement>("button")!;
  await act(async () => button.click());
  expect(button.getAttribute("aria-pressed")).toBe("false");
  await click("重排");
  expect(portal.querySelector("button")).toBe(button);
  expect(button.disabled).toBe(true);
  await act(async () => button.click());
  expect(button.getAttribute("aria-pressed")).toBe("false");
  await click("对照");
  expect(portal.querySelector("button")).toBe(button);
  expect(button.disabled).toBe(false);
  expect(button.getAttribute("aria-pressed")).toBe("false");
});

it("publishes parsed source anchors rather than replacing them with raw viewport emissions", async () => {
  await act(async () =>
    fixture.events!.readingAnchor?.({ blockId: "p1-b1", fraction: 0.5 }),
  );
  expect(events.location).toHaveBeenLastCalledWith(
    expect.objectContaining({
      page: 1,
      x: 0.1,
      y: 0.35,
      reflowPosition: { page: 1, blockId: "p1-b1" },
    }),
    expect.any(Number),
  );
  events.location.mockClear();
  await act(async () =>
    fixture.events!.location({ type: "pdf", page: 1, x: 0.7, y: 0.9 }, 0.1),
  );
  expect(events.location).not.toHaveBeenCalled();
  await click("重排");
  events.location.mockClear();
  await act(async () => {
    fixture.events!.location({ type: "pdf", page: 9 }, 0.9);
    fixture.events!.readingAnchor?.({ blockId: "p9-b1", fraction: 0 });
  });
  expect(events.location).not.toHaveBeenCalled();
  expect(fixture.ready!.getLocation()).toMatchObject({
    page: 1,
    reflowPosition: { page: 1, blockId: "p1-b1" },
  });
});

it("restores a late parsed paragraph in native mode without reviving an older paragraph", async () => {
  await act(async () =>
    fixture.events!.readingAnchor?.({ blockId: "p4-b1", fraction: 0.1 }),
  );
  await click("关闭同步滚动");
  await click("重排");
  await click("原文");
  vi.mocked(adapter.followBlock!).mockClear();
  await renderView(defaultTheme, [
    {
      id: "p4-b1",
      page: 4,
      label: "text",
      text: "Late paragraph.",
      bounds: { x: 0.1, y: 0.3, width: 0.5, height: 0.2 },
    },
  ]);
  expect(adapter.followBlock).toHaveBeenLastCalledWith({
    blockId: "p4-b1",
    fraction: 0.1,
  });
  expect(events.location).toHaveBeenLastCalledWith(
    expect.objectContaining({
      page: 4,
      reflowPosition: { page: 4, blockId: "p4-b1" },
    }),
    expect.any(Number),
  );
});

it("keeps a newer explicit navigation when an older native navigation finishes after a mode switch", async () => {
  const later: PDFBlock = {
    id: "p2-b1",
    page: 2,
    label: "text",
    text: "New navigation target.",
    bounds: { x: 0.1, y: 0.3, width: 0.5, height: 0.2 },
  };
  await renderView(defaultTheme, [later]);
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  vi.mocked(adapter.goTo).mockReturnValueOnce(promise);
  let first: Promise<void>;
  await act(async () => {
    first = fixture.ready!.goTo({ type: "pdf", page: 1 });
  });
  await click("重排");
  await act(async () =>
    fixture.ready!.goTo({ type: "pdf", page: 2, reflowBlockId: later.id }),
  );
  await act(async () => {
    resolve();
    await first!;
  });
  await click("对照");
  expect(adapter.followBlock).toHaveBeenLastCalledWith({
    blockId: later.id,
    fraction: 0,
  });
  expect(events.location).toHaveBeenLastCalledWith(
    expect.objectContaining({
      page: 2,
      reflowPosition: { page: 2, blockId: later.id },
    }),
    expect.any(Number),
  );
});

it("centers the reflow paragraph after the reading pane expands to full width", async () => {
  await act(async () =>
    fixture.events!.readingAnchor?.({ blockId: "p1-b1", fraction: 0.5 }),
  );
  const raf = globalThis.requestAnimationFrame;
  const caf = globalThis.cancelAnimationFrame;
  let next = 0;
  const frames = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++next, callback);
    return next;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  let expanded = false;
  let pane: HTMLElement | undefined;
  const rect = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      if (this.dataset.reflowBlock === "p1-b1")
        return new DOMRect(
          0,
          (expanded ? 1000 : 600) - (pane?.scrollTop ?? 0),
          expanded ? 800 : 400,
          200,
        );
      return new DOMRect(0, 0, expanded ? 800 : 400, 400);
    });
  const frame = async () =>
    act(async () => {
      const callbacks = [...frames.values()];
      frames.clear();
      callbacks.forEach((callback) => callback(performance.now()));
    });
  try {
    await act(async () => {
      [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
        .find((button) => button.textContent === "重排")!
        .click();
    });
    pane = host.querySelector<HTMLElement>(".translation-document")!;
    await frame();
    expanded = true;
    await frame();
    const paragraph = pane
      .querySelector<HTMLElement>('[data-reflow-block="p1-b1"]')!
      .getBoundingClientRect();
    const viewport = pane.getBoundingClientRect();
    expect(paragraph.top + paragraph.height / 2).toBeCloseTo(
      viewport.top + viewport.height / 2,
    );
  } finally {
    rect.mockRestore();
    vi.stubGlobal("requestAnimationFrame", raf);
    vi.stubGlobal("cancelAnimationFrame", caf);
  }
});

it("keeps the current paragraph centered before the first frame when alternating text modes", async () => {
  const rect = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      const top =
        host.querySelector<HTMLElement>(".translation-document")?.scrollTop ??
        0;
      if (this.dataset.reflowBlock === "p1-b1")
        return new DOMRect(0, 1000 - top, 600, 200);
      if (this.dataset.readerRow === "p1-b1")
        return new DOMRect(0, 400 - top, 600, 100);
      return new DOMRect(0, 0, 600, 400);
    });
  const raf = globalThis.requestAnimationFrame;
  const caf = globalThis.cancelAnimationFrame;
  try {
    await act(async () =>
      fixture.events!.readingAnchor?.({ blockId: "p1-b1", fraction: 0.5 }),
    );
    await click("重排");
    await act(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
    });
    let next = 0;
    vi.stubGlobal("requestAnimationFrame", () => ++next);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    for (const mode of ["译文", "重排", "译文", "重排"]) {
      await act(async () => {
        [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
          .find((button) => button.textContent === mode)!
          .click();
      });
      const pane = host.querySelector<HTMLElement>(".translation-document")!;
      const paragraph = pane
        .querySelector<HTMLElement>(
          mode === "重排"
            ? '[data-reflow-block="p1-b1"]'
            : '[data-reader-row="p1-b1"]',
        )!
        .getBoundingClientRect();
      const viewport = pane.getBoundingClientRect();
      expect(paragraph.top + paragraph.height / 2).toBeCloseTo(
        viewport.top + viewport.height / 2,
      );
    }
  } finally {
    rect.mockRestore();
    vi.stubGlobal("requestAnimationFrame", raf);
    vi.stubGlobal("cancelAnimationFrame", caf);
  }
});

it.each([
  ["header", "2"],
  ["footer", "2"],
  ["number", "2"],
  ["header_image", "2"],
  ["footer_image", "2"],
  ["text", "2"],
  ["text", ""],
  ["text", " \t\n "],
])(
  "saves native PDF progress with an unreadable page block (%s, %j)",
  async (label, text) => {
    await renderView(defaultTheme, [
      {
        id: "p2-decoration",
        page: 2,
        label,
        text,
        bounds: { x: 0.45, y: 0.96, width: 0.1, height: 0.02 },
      },
    ]);
    const location = { type: "pdf" as const, page: 2, x: 0.1, y: 0.4 };
    const native = vi.spyOn(adapter, "getLocation").mockReturnValue(location);
    try {
      await act(async () =>
        fixture.events!.readingAnchor?.({ blockId: "p1-b1", fraction: 0.5 }),
      );
      await act(async () => fixture.events!.location(location, 0.5));
      expect(events.location).toHaveBeenLastCalledWith(location, 0.5);
      expect(fixture.ready!.getLocation()).toEqual(location);
    } finally {
      native.mockRestore();
    }
  },
);

it("captures zoom before leaving source and restores it after source geometry commits", async () => {
  vi.useFakeTimers();
  try {
    for (let i = 0; i < 3; i++) {
      await click("对照");
      expect(adapter.captureSourceZoom).toHaveBeenCalledTimes(i + 1);
      await act(async () => vi.advanceTimersByTimeAsync(600));
      await click("原文");
      expect(adapter.restoreSourceZoom).toHaveBeenCalledTimes(i);
      await act(async () => vi.advanceTimersByTimeAsync(600));
      expect(adapter.restoreSourceZoom).toHaveBeenCalledTimes(i + 1);
    }
  } finally {
    vi.useRealTimers();
  }
});

it("does not save source zoom when switching with synchronization disabled", async () => {
  await click("关闭同步滚动");
  await click("对照");
  expect(adapter.captureSourceZoom).not.toHaveBeenCalled();
});

it("cancels a queued source restore when the mode reverses, including a translation detour", async () => {
  vi.useFakeTimers();
  try {
    await click("对照");
    await click("原文");
    await click("对照");
    await act(async () => vi.advanceTimersByTimeAsync(600));
    expect(adapter.restoreSourceZoom).not.toHaveBeenCalled();
    await click("译文");
    await click("原文");
    await act(async () => vi.advanceTimersByTimeAsync(600));
    expect(adapter.restoreSourceZoom).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it.each(["wheel", "pointerdown", "keydown"] as const)(
  "drops a queued source restore after %s input before source geometry commits",
  async (type) => {
    vi.useFakeTimers();
    try {
      await click("对照");
      await act(async () => vi.advanceTimersByTimeAsync(600));
      await click("原文");
      // The restore waits two frames for the source pane to expand. Input in
      // that window owns the new center and zoom.
      const source = host.querySelector(".translation-source")!;
      await act(async () =>
        source.dispatchEvent(
          type === "wheel"
            ? new WheelEvent(type, { bubbles: true, deltaY: 80 })
            : type === "keydown"
              ? new KeyboardEvent(type, { bubbles: true, key: "ArrowDown" })
              : new MouseEvent(type, { bubbles: true }),
        ),
      );
      vi.mocked(adapter.setTheme).mockClear();
      vi.mocked(adapter.followBlock!).mockClear();
      await act(async () => vi.advanceTimersByTimeAsync(600));
      expect(adapter.restoreSourceZoom).not.toHaveBeenCalled();
      expect(adapter.discardSourceZoom).toHaveBeenCalledOnce();
      expect(adapter.setTheme).not.toHaveBeenCalled();
      expect(adapter.followBlock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each(["reflow", "translation"] as const)(
  "restores %s from page coordinates when reparsing replaced the saved paragraph ID",
  async (mode) => {
    await act(async () => root.unmount());
    root = createRoot(host);
    await renderView(
      defaultTheme,
      [
        {
          id: "p2-current",
          page: 2,
          label: "text",
          text: "Reparsed paragraph.",
          bounds: { x: 0.1, y: 0.3, width: 0.5, height: 0.2 },
        },
      ],
      [],
      { left: true, right: true },
      {
        type: "pdf",
        page: 2,
        x: 0.2,
        y: 0.4,
        reflowPosition: { page: 2, blockId: "p2-before-reparse" },
      },
      mode,
    );
    expect(fixture.ready!.getLocation()).toMatchObject({
      type: "pdf",
      page: 2,
      reflowPosition: { page: 2, blockId: "p2-current" },
    });
    expect(events.location).toHaveBeenLastCalledWith(
      expect.objectContaining({
        page: 2,
        reflowPosition: { page: 2, blockId: "p2-current" },
      }),
      expect.any(Number),
    );
  },
);

it.each(["unparsed", "decoration", "empty"] as const)(
  "saves native progress while restoring a PDF page with %s content",
  async (kind) => {
    await act(async () => root.unmount());
    root = createRoot(host);
    await renderView(
      defaultTheme,
      kind === "unparsed"
        ? []
        : [
            {
              id: "p2-unreadable",
              page: 2,
              label: kind === "decoration" ? "footer" : "text",
              text: kind === "decoration" ? "2" : "",
              bounds: { x: 0.45, y: 0.96, width: 0.1, height: 0.02 },
            },
          ],
      [],
      { left: true, right: true },
      { type: "pdf", page: 2, x: 0.1, y: 0.3 },
      "source",
    );
    const location = { type: "pdf" as const, page: 2, x: 0.1, y: 0.6 };
    const native = vi.spyOn(adapter, "getLocation").mockReturnValue(location);
    try {
      await act(async () => fixture.events!.location(location, 0.5));
      expect(events.location).toHaveBeenLastCalledWith(location, 0.5);
      expect(fixture.ready!.getLocation()).toEqual(location);
    } finally {
      native.mockRestore();
    }
  },
);

it("does not overwrite an exact source viewport restore with fitting or paragraph following", async () => {
  await act(async () =>
    fixture.events!.readingAnchor?.({ blockId: "p1-b1", fraction: 0.2 }),
  );
  await click("对照");
  vi.useFakeTimers();
  try {
    await act(async () => vi.advanceTimersByTimeAsync(600));
    vi.mocked(adapter.restoreSourceZoom!).mockReturnValueOnce(true);
    vi.mocked(adapter.followBlock!).mockClear();
    vi.mocked(adapter.setTheme).mockClear();
    await click("原文");
    await act(async () => vi.advanceTimersByTimeAsync(600));
    expect(adapter.followBlock).not.toHaveBeenCalled();
    expect(adapter.setTheme).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("follows the paragraph without refitting when only the source zoom was restored", async () => {
  await act(async () =>
    fixture.events!.readingAnchor?.({ blockId: "p1-b1", fraction: 0.2 }),
  );
  await click("对照");
  vi.useFakeTimers();
  try {
    await act(async () => vi.advanceTimersByTimeAsync(600));
    vi.mocked(adapter.restoreSourceZoom!).mockReturnValueOnce(false);
    vi.mocked(adapter.followBlock!).mockClear();
    vi.mocked(adapter.setTheme).mockClear();
    await click("原文");
    await act(async () => vi.advanceTimersByTimeAsync(600));
    expect(adapter.setTheme).not.toHaveBeenCalled();
    expect(adapter.followBlock).toHaveBeenCalledWith(
      expect.objectContaining({ blockId: "p1-b1" }),
    );
  } finally {
    vi.useRealTimers();
  }
});

it("preserves the new reading center after manual input in parallel mode", async () => {
  await click("对照");
  await act(async () =>
    host
      .querySelector(".translation-source")!
      .dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 80 })),
  );
  vi.useFakeTimers();
  try {
    await click("原文");
    await act(async () => vi.advanceTimersByTimeAsync(600));
    expect(adapter.restoreSourceZoom).toHaveBeenCalledWith("current");
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the queued source restore when OCR blocks arrive before it runs", async () => {
  await click("对照");
  vi.useFakeTimers();
  try {
    vi.mocked(adapter.restoreSourceZoom!).mockReturnValueOnce(true);
    await click("原文");
    await renderView(defaultTheme, [
      {
        id: "p2-scan",
        page: 2,
        label: "text",
        text: "Recognized paragraph.",
        bounds: { x: 0.1, y: 0.3, width: 0.5, height: 0.2 },
      },
    ]);
    expect(adapter.restoreSourceZoom).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(600));
    expect(adapter.restoreSourceZoom).toHaveBeenCalledExactlyOnceWith("saved");
  } finally {
    vi.useRealTimers();
  }
});

it("lets an explicit jump supersede the queued source viewport restore", async () => {
  await click("对照");
  vi.useFakeTimers();
  try {
    await click("原文");
    const target = { type: "pdf" as const, page: 3, y: 0.6 };
    await act(async () => fixture.ready!.goTo(target));
    await act(async () => vi.advanceTimersByTimeAsync(600));
    expect(adapter.goTo).toHaveBeenCalledExactlyOnceWith(target);
    expect(adapter.discardSourceZoom).toHaveBeenCalledOnce();
    expect(adapter.restoreSourceZoom).not.toHaveBeenCalled();
    expect(events.location).toHaveBeenLastCalledWith(
      target,
      expect.any(Number),
    );
  } finally {
    vi.useRealTimers();
  }
});

it("jumps near a distant annotation before focusing it, and focuses a near one directly", async () => {
  const location = { type: "pdf" as const, page: 1, x: 0.1, y: 0.2 };
  vi.mocked(adapter.goTo).mockClear();
  vi.mocked(adapter.focusBlock!).mockClear();
  // Far: a focus measured from unsettled layout misses, so jump first.
  await act(async () => fixture.ready!.focusLocation?.(location));
  expect(adapter.goTo).toHaveBeenCalledOnce();
  expect(vi.mocked(adapter.goTo).mock.invocationCallOrder[0]).toBeLessThan(
    vi.mocked(adapter.focusBlock!).mock.invocationCallOrder[0],
  );
  // Near: no extra jump.
  vi.mocked(adapter.goTo).mockClear();
  (adapter as { isNear?: () => boolean }).isNear = () => true;
  try {
    await act(async () => fixture.ready!.focusLocation?.(location));
  } finally {
    delete (adapter as { isNear?: () => boolean }).isNear;
  }
  expect(adapter.goTo).not.toHaveBeenCalled();
  expect(adapter.focusBlock).toHaveBeenLastCalledWith("p1-b1", "source");
});

it("drops a distant jump's focus when the reader scrolls while it settles", async () => {
  vi.mocked(adapter.focusBlock!).mockClear();
  await act(async () => {
    const jump = fixture.ready!.focusLocation?.({
      type: "pdf",
      page: 1,
      x: 0.1,
      y: 0.2,
    });
    // The jump has landed; the layout is settling.
    await new Promise(requestAnimationFrame);
    host
      .querySelector(".translation-source")!
      .dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 80 }));
    await jump;
  });
  expect(adapter.focusBlock).not.toHaveBeenCalled();
});

it("keeps only the original and reflow for a first-language document", async () => {
  await act(async () =>
    root.render(
      <PDFReadingView
        document={{ id: "doc", type: "pdf" } as Document}
        nativeLanguage
        theme={defaultTheme}
        readingMode="source"
        onReadingModeChange={() => {}}
        annotations={[]}
        blocks={[
          {
            id: "p1-b1",
            page: 1,
            label: "text",
            text: "这是中文原文段落。",
            bounds: { x: 0.1, y: 0.2, width: 0.3, height: 0.3 },
          },
        ]}
        events={events}
        onOutlineChange={() => {}}
        onReady={() => {}}
      />,
    ),
  );
  expect(
    Array.from(host.querySelectorAll('[role="tab"]')).map(
      (tab) => tab.textContent,
    ),
  ).toEqual(["原文", "重排"]);
  expect(host.textContent).not.toContain("翻译");
  expect(host.textContent).not.toContain("对照");
});

it.each(["parallel", "reflow"] as const)(
  "only renders the changed translated paragraph in %s",
  async (mode) => {
    await renderView(
      defaultTheme,
      [
        {
          id: "p2-b1",
          page: 2,
          label: "text",
          text: "Sibling.",
          bounds: { x: 0, y: 0, width: 1, height: 0.1 },
        },
      ],
      [],
      undefined,
      undefined,
      mode,
    );
    await act(async () =>
      fixture.push!({
        event: "translation",
        data: {
          blockId: "p2-b1",
          sourceHash: "sibling",
          status: "complete",
          target: "相邻段落",
        },
      }),
    );
    await act(async () => {
      await new Promise(requestAnimationFrame);
    });
    expect(host.textContent).toContain("相邻段落");
    fixture.renderMarkdown.mockClear();
    await act(async () =>
      fixture.push!({
        event: "translation",
        data: {
          ...fixture.translations[0],
          target: "更新段落",
        },
      }),
    );
    await act(async () => {
      await new Promise(requestAnimationFrame);
    });
    expect(fixture.renderMarkdown.mock.calls).toEqual([["更新段落"]]);
  },
);

it("keeps first-language reflow tools in sync with text and local recognition preferences", async () => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 300, 40),
  );
  const bounds = { x: 0.1, y: 0.2, width: 0.8, height: 0.1 };
  const blocks = [
    { id: "p1-b1", page: 1, label: "text", text: "母语原文", bounds },
    {
      id: "p1-b2",
      page: 1,
      label: "display_formula",
      text: "$x$",
      image: "formula.png",
      bounds,
    },
  ];
  fixture.translations = blocks.map((block) => ({
    blockId: block.id,
    sourceHash: "hash",
    status: "idle",
    target: "",
  }));
  const draw = async (formulaOriginal: boolean) =>
    act(async () =>
      root.render(
        <PDFReadingView
          document={{ id: "native", type: "pdf" } as Document}
          nativeLanguage
          theme={{ ...defaultTheme, textReflow: true, formulaOriginal }}
          readingMode="reflow"
          onReadingModeChange={() => {}}
          annotations={[]}
          blocks={blocks}
          events={events}
          onOutlineChange={() => {}}
          onReady={() => {}}
        />,
      ),
    );
  await draw(false);
  const hover = async (id: string) =>
    act(async () =>
      host
        .querySelector(`[data-reflow-block="${id}"]`)!
        .dispatchEvent(new MouseEvent("pointermove", { bubbles: true })),
    );
  await hover("p1-b1");
  expect(host.querySelector("[data-reflow-source]")?.textContent).toBe(
    "母语原文",
  );
  expect(host.querySelector("[data-block-action='copy']")).toBeTruthy();
  expect(
    host.querySelector(
      "[data-block-action='translate'],[data-translation-block]",
    ),
  ).toBeNull();
  await hover("p1-b2");
  expect(host.querySelector("[aria-label='识别公式']")).toBeTruthy();
  await draw(true);
  expect(host.querySelector("[aria-label='识别公式']")).toBeNull();
  expect(host.querySelector("[aria-label='复制 LaTeX']")).toBeTruthy();
});

it("renders a numbered reference without linking it", async () => {
  await renderReflowView(defaultTheme, [
    {
      id: "p9-ref",
      page: 9,
      bounds: { x: 0.1, y: 0.2, width: 0.8, height: 0.6 },
      label: "reference",
      text: "15 R. D. Mil- roy, H2O, 1999.",
    },
  ]);
  const entry = host.querySelector('[data-reference-number="15"]')!;
  expect(entry.querySelector(".reference-marker")?.textContent).toBe("15");
  expect(entry.textContent).toContain("Milroy, H2O");
  expect(entry.querySelector("a")).toBeNull();
});

it.each([
  ["Prior work [2].", "[1] First. [2] Second.", "2"],
  ["Prior work [15].", "14 First. 15 R. D. Milroy.", "15"],
  ["Prior work [15].", "[14] First. [15] R. D. Milroy.", "15"],
])(
  "jumps from %s to the second entry in %s / %s",
  async (text, refs, label) => {
    const reference = {
      id: "p9-ref",
      page: 9,
      label: "reference",
      text: refs,
      bounds: { x: 0.1, y: 0.2, width: 0.8, height: 0.6 },
    };
    const paragraph = {
      id: "p2-b2",
      page: 2,
      label: "text",
      text,
      bounds: reference.bounds,
    };
    await renderReflowView(
      defaultTheme,
      [paragraph, reference],
      [
        {
          id: "hit",
          blockId: reference.id,
          excerpt: "First",
          location: { type: "pdf", page: 9 },
        },
      ],
    );
    const pane = host.querySelector<HTMLElement>(".translation-document")!;
    pane.getBoundingClientRect = () => new DOMRect(0, 0, 600, 600);
    const row = pane.querySelector<HTMLElement>(
      '[data-reflow-block="p9-ref"][data-reader-row][data-search-hit]',
    )!;
    row.getBoundingClientRect = () =>
      new DOMRect(0, 1000 - pane.scrollTop, 600, 400);
    const second = row.querySelector<HTMLElement>(
      `[data-reference-number="${label}"]`,
    )!;
    second.getBoundingClientRect = () =>
      new DOMRect(0, 1200 - pane.scrollTop, 600, 200);
    const flash = vi.fn();
    second.animate = flash;
    expect(row.querySelector("a")).toBeNull();
    await act(async () =>
      pane
        .querySelector<HTMLAnchorElement>('[data-reflow-source="p2-b2"] a')!
        .click(),
    );
    expect(fixture.ready!.getLocation()).toMatchObject({
      page: 9,
      reflowBlockId: "p9-ref",
      y: 0.5,
    });
    expect(pane.scrollTop).toBeCloseTo(900);
    expect(flash).toHaveBeenCalledOnce();
  },
);

it.each(["对照", "译文"])(
  "aligns a merged citation to the outer row in %s",
  async (mode) => {
    fixture.translations[0].target = "离子速度。[27,28]";
    const reference = {
      id: "refs",
      page: 9,
      label: "reference_content",
      text: "27 First. 28 Second.",
      bounds: { x: 0.1, y: 0.2, width: 0.8, height: 0.6 },
    };
    await renderView(defaultTheme, [
      reference,
      {
        ...reference,
        id: "empty",
        label: "reference",
        text: "  ",
      },
      {
        ...reference,
        id: "crop",
        text: "",
        image: "references.png",
      },
    ]);
    await click(mode);
    const { pane, block } = translationGeometry();
    const link = block.querySelector<HTMLAnchorElement>(
      "[data-translation-block] a:last-of-type",
    )!;
    expect(
      block.matches("section[data-reader-row]:not([data-translation-block])"),
    ).toBe(true);
    expect(
      Array.from(
        pane.querySelectorAll<HTMLElement>('section[data-reader-row="empty"]'),
        (row) => row.dataset.readerRow,
      ),
    ).toEqual([]);
    const row = pane.querySelector<HTMLElement>(
      'section[data-reader-row="refs"]',
    )!;
    const entry = row.querySelector<HTMLElement>(
      '[data-reference-number="28"]',
    )!;
    row.getBoundingClientRect = () =>
      new DOMRect(0, 1000 - pane.scrollTop, 600, 400);
    entry.getBoundingClientRect = () =>
      new DOMRect(0, 1200 - pane.scrollTop, 600, 200);
    block.getBoundingClientRect = () =>
      new DOMRect(0, 600 - pane.scrollTop, 600, 400);
    rowResizes.get(block)!();
    rowResizes.get(row)!();
    const flash = vi.fn();
    entry.animate = flash;
    const native = { type: "pdf" as const, page: 9, x: 0.5, y: 0.71 };
    const resolve = vi.fn(async () => native);
    adapter.resolveCitation = resolve;
    try {
      await act(async () => link.click());
      expect(pane.scrollTop).toBeCloseTo(900);
      expect(flash).toHaveBeenCalledOnce();
      if (mode === "译文") {
        expect(resolve).not.toHaveBeenCalled();
        return;
      }
      expect(adapter.goTo).toHaveBeenLastCalledWith(native);
      delete adapter.resolveCitation;
      pane.scrollTop = 0;
      await act(async () => link.click());
      expect(adapter.goTo).toHaveBeenLastCalledWith(
        expect.objectContaining({ page: 9, reflowBlockId: "refs", y: 0.5 }),
      );
      expect(pane.scrollTop).toBeCloseTo(900);
      flash.mockClear();
      vi.mocked(adapter.goTo).mockClear();
      adapter.resolveCitation = resolve;
      await act(async () => {
        link.click();
        pane.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
        pane.scrollTop = 42;
      });
      expect(adapter.goTo).not.toHaveBeenCalled();
      expect(flash).not.toHaveBeenCalled();
      expect(pane.scrollTop).toBe(42);
    } finally {
      delete adapter.resolveCitation;
    }
  },
);

for (const stage of ["goTo", "layoutSettled"] as const) {
  it.each(["wheel", "pointerdown", "next", "mode", "unmount", "zoom"])(
    `revokes a distant focus during ${stage} on %s without publishing or flashing`,
    async (interrupt) => {
      await click("对照");
      const { pane } = translationGeometry();
      const layout = vi.spyOn(motion, "layoutSettled");
      const beginNavigation = vi.fn((_token: NavigationToken) => adapter);
      Object.assign(adapter, { beginNavigation });
      try {
        let release!: () => void;
        const gate = new Promise<void>((done) => {
          release = done;
        });
        const delayed = stage === "goTo" ? vi.mocked(adapter.goTo) : layout;
        delayed.mockClear().mockReturnValueOnce(gate);
        events.location.mockClear();
        let pending!: Promise<void>;
        await act(async () => {
          pending = fixture.ready!.focusLocation!({
            type: "pdf",
            page: 1,
            quote: "old",
          });
        });
        expect(delayed).toHaveBeenCalledOnce();
        expect(beginNavigation).toHaveBeenCalledOnce();
        expect(events.location).not.toHaveBeenCalled();
        const [token] = beginNavigation.mock.calls[0];
        const next = () => fixture.ready!.goTo({ type: "pdf", page: 3 });
        if (interrupt === "mode") await click("原文");
        else if (interrupt === "unmount")
          await act(async () => root.render(null));
        else if (interrupt === "next") await act(next);
        else
          await act(async () => {
            if (interrupt === "zoom") token.cancel();
            else if (interrupt === "wheel")
              host
                .querySelector(".translation-source")!
                .dispatchEvent(
                  new WheelEvent("wheel", { bubbles: true, deltaY: 80 }),
                );
            else
              pane.dispatchEvent(
                new MouseEvent("pointerdown", { bubbles: true }),
              );
          });
        expect(token.cancelled).toBe(true);
        pane.scrollTop = 42;
        const published = events.location.mock.calls.length;
        await act(async () => {
          release();
          await pending;
        });
        expect(pane.scrollTop).toBe(42);
        expect(events.location).toHaveBeenCalledTimes(published);
        expect(adapter.focusBlock).not.toHaveBeenCalled();
        expect(adapter.flashReference).not.toHaveBeenCalled();
        if (stage === "goTo") expect(layout).not.toHaveBeenCalled();
        if (interrupt === "unmount") return;
        if (interrupt !== "next") await act(next);
        expect(events.location).toHaveBeenLastCalledWith(
          expect.objectContaining({ page: 3 }),
          expect.any(Number),
        );
      } finally {
        layout.mockRestore();
        Reflect.deleteProperty(adapter, "beginNavigation");
      }
    },
  );
}

it("prevents a cancelled reference from triggering the workspace fallback or a late flash", async () => {
  const target = { type: "pdf" as const, page: 1, quote: "First sentence." };
  let release!: () => void;
  vi.mocked(adapter.focusBlock!).mockReturnValueOnce(
    new Promise((done) => {
      release = done;
    }),
  );
  const reader = fixture.ready!;
  await act(async () => {
    const visit = reader.focusReference!(target, target.quote);
    await reader.goTo({ type: "pdf", page: 4 });
    release();
    if (!(await visit)) await reader.goTo(target);
    reader.flashReference!(target, target.quote);
  });
  expect(adapter.goTo).toHaveBeenCalledExactlyOnceWith({
    type: "pdf",
    page: 4,
  });
  expect(adapter.flashReference).not.toHaveBeenCalled();
  expect(events.location).toHaveBeenLastCalledWith(
    expect.objectContaining({ page: 4 }),
    expect.any(Number),
  );
  await act(async () => {
    await reader.focusReference!(target, target.quote);
    reader.flashReference!(target, target.quote);
  });
  expect(adapter.flashReference).toHaveBeenCalledExactlyOnceWith(
    target,
    target.quote,
  );
  expect(events.location).toHaveBeenLastCalledWith(
    expect.objectContaining({
      reflowPosition: { page: 1, blockId: "p1-b1" },
    }),
    expect.any(Number),
  );
});

it("holds the same command through block focus and drops its late progress and flash on a new jump", async () => {
  let release!: () => void;
  vi.mocked(adapter.focusBlock!).mockReturnValueOnce(
    new Promise((done) => {
      release = done;
    }),
  );
  const beginNavigation = vi.fn((_token: NavigationToken) => adapter);
  Object.assign(adapter, { beginNavigation });
  try {
    events.location.mockClear();
    let pending!: Promise<void>;
    await act(async () => {
      pending = fixture.ready!.focusLocation!({
        type: "pdf",
        page: 1,
        quote: "old",
      });
      await vi.waitFor(() => expect(adapter.focusBlock).toHaveBeenCalledOnce());
    });
    expect(beginNavigation).toHaveBeenCalledOnce();
    await act(async () => {
      await fixture.ready!.goTo({ type: "pdf", page: 1 });
      release();
      await pending;
    });
    expect(beginNavigation.mock.calls[0][0].cancelled).toBe(true);
    expect(beginNavigation.mock.calls[1][0].cancelled).toBe(false);
    expect(adapter.flashReference).not.toHaveBeenCalled();
    expect(events.location).not.toHaveBeenCalledWith(
      expect.objectContaining({ quote: "old" }),
    );
  } finally {
    Reflect.deleteProperty(adapter, "beginNavigation");
  }
});

it("leaves the translated viewport and progress to the reader after an annotation jump is interrupted", async () => {
  await click("对照");
  const { pane } = translationGeometry();
  let release!: () => void;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  const layout = vi.spyOn(motion, "layoutSettled").mockReturnValueOnce(gate);
  adapter.jumpToAnnotation = vi.fn(async () => {});
  try {
    events.location.mockClear();
    const target = { type: "pdf" as const, page: 1, y: 0.35 };
    let pending!: Promise<void>;
    await act(async () => {
      pending = fixture.ready!.jumpToAnnotation!(target);
    });
    expect(adapter.jumpToAnnotation).toHaveBeenCalledExactlyOnceWith(target);
    expect(layout).toHaveBeenCalledOnce();
    await act(async () => {
      pane.dispatchEvent(
        new WheelEvent("wheel", { bubbles: true, deltaY: 100 }),
      );
      pane.scrollTop = 80;
      release();
      await pending;
    });
    expect(events.location).not.toHaveBeenCalled();
    expect(pane.scrollTop).toBe(80);
    await act(async () => fixture.ready!.jumpToAnnotation!(target));
    expect(pane.scrollTop).toBeCloseTo(400);
    expect(events.location).toHaveBeenCalledOnce();
  } finally {
    delete adapter.jumpToAnnotation;
    layout.mockRestore();
  }
});

it("keeps reference back navigation and the foreground selection when a hidden outline arrives", async () => {
  const doc = { id: "background", type: "pdf" } as Document;
  const marks = {
    markSaving: { current: false },
    setSelection: vi.fn(),
    setTranslationSelection: vi.fn(),
    setAnnotationTarget: vi.fn(),
  };
  let navigation!: ReturnType<typeof useReaderNavigation>;
  const ready = vi.fn();
  function Background() {
    const [reader, setReader] = useState<ReaderAdapter>();
    navigation = useReaderNavigation({
      adapter: reader,
      active: false,
      doc,
      theme: defaultTheme,
      annotationState: marks,
      readerPanels: {},
    } as unknown as Parameters<typeof useReaderNavigation>[0]);
    useWorkspaceLifetime({
      adapter: reader,
      doc,
      active: false,
      chatSessions: {},
      chatComposer: {},
      annotationState: marks,
      readerNavigation: navigation,
    } as unknown as Parameters<typeof useWorkspaceLifetime>[0]);
    return (
      <ControlledPDFReadingView
        document={doc}
        active={false}
        theme={defaultTheme}
        annotations={[]}
        blocks={[]}
        events={events}
        onReady={(value) => {
          ready(value);
          setReader(value);
        }}
        onOutlineChange={navigation.setTOC}
      />
    );
  }
  await act(async () => root.render(<Background />));
  const origin = { type: "pdf" as const, page: 4 };
  navigation.navigationRef.current!.remember(origin);
  const text = document.createElement("span");
  text.textContent = "foreground";
  document.body.append(text);
  const selection = window.getSelection()!;
  selection.selectAllChildren(text);
  expect(selection.toString()).toBe("foreground");
  const flushes = vi.mocked(flushProgress).mock.calls.length;
  const clears = vi.mocked(adapter.clearSelection).mock.calls.length;
  const outline = [{ label: "Chapter" } as TOCItem];
  await act(async () => fixture.outline!(outline));
  expect(navigation.toc).toBe(outline);
  expect(ready).toHaveBeenCalledTimes(1);
  expect(selection.toString()).toBe("foreground");
  expect(adapter.clearSelection).toHaveBeenCalledTimes(clears);
  expect(flushProgress).toHaveBeenCalledTimes(flushes);
  expect(navigation.navigationRef.current!.origin).toEqual(origin);
  await act(async () => navigation.returnFromReference());
  expect(adapter.goTo).toHaveBeenCalledWith(origin);
  text.remove();
});

it("mounts a bounded window when jumping through a thousand pages", async () => {
  const blocks = Array.from({ length: 15000 }, (_, i) => ({
    id: "row-" + i,
    page: 1 + Math.floor(i / 15),
    label: "text",
    text: "paragraph " + i,
    bounds: { x: 0.1, y: (i % 15) / 15, width: 0.8, height: 0.05 },
  }));
  await renderView(defaultTheme, blocks);
  await click("重排");
  const pane = host.querySelector<HTMLElement>(".translation-document")!;
  pane.getBoundingClientRect = () => new DOMRect(0, 0, 1280, 1440);
  for (const page of [42, 500, 1000, 42]) {
    const id = "row-" + (page - 1) * 15;
    await act(async () =>
      fixture.ready!.goTo({ type: "pdf", page, reflowBlockId: id }),
    );
    const row = pane.querySelector<HTMLElement>(
      '[data-reader-row="' + id + '"]',
    )!;
    expect(row).toBeTruthy();
    expect(
      Number.parseFloat(row.parentElement!.style.top) - pane.scrollTop,
    ).toBeCloseTo(720);

    expect(pane.querySelectorAll("[data-reader-row]").length).toBeLessThan(120);
    expect(fixture.ready!.getLocation()).toMatchObject({
      page,
      reflowBlockId: id,
    });
  }
});

it("skips empty reference runs and navigates only to readable pages", async () => {
  const bounds = { x: 0, y: 0, width: 1, height: 0.1 };
  await renderView(defaultTheme, [
    ...Array.from({ length: 500 }, (_, i) => ({
      id: "empty" + i,
      page: 2,
      label: "reference_content",
      text: "  ",
      bounds,
    })),
    { id: "footer", page: 3, label: "footer", text: "3", bounds },
    { id: "last", page: 4, label: "text", text: "Last", bounds },
  ]);
  await click("重排");
  expect(host.querySelectorAll("[data-virtual-row]")).toHaveLength(2);
  await act(async () => fixture.ready!.goTo({ type: "pdf", page: 3 }));
  expect(fixture.ready!.getLocation()).toMatchObject({
    page: 4,
    reflowBlockId: "last",
  });
  await act(async () => fixture.ready!.next());
  expect(fixture.ready!.getLocation()).toMatchObject({
    page: 4,
    reflowBlockId: "last",
  });
  await act(async () => fixture.ready!.previous());
  expect(fixture.ready!.getLocation()).toMatchObject({ page: 1 });
});

it("keeps a fresh narrow reflow at the top through measurement and width reestimation, then preserves the scrolled center", async () => {
  const theme = {
    ...defaultTheme,
    sourceReflow: true,
    fontSize: 1,
    lineHeight: 1.5,
  };
  const pages = Array.from({ length: 100 }, (_, i) => ({
    ...textPage(i + 1),
    text: "x".repeat(78),
  }));
  const bounds = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("translation-document"))
        return new DOMRect(0, 0, 376, 900);
      if (this.firstElementChild?.hasAttribute("data-virtual-row"))
        return new DOMRect(0, 32 - this.parentElement!.scrollTop, 376, 6800);
      return new DOMRect();
    });
  vi.useFakeTimers();
  try {
    await act(async () =>
      root.render(
        <ControlledPDFReadingView
          key="narrow"
          document={{ id: "narrow", type: "pdf" } as Document}
          theme={theme}
          annotations={[]}
          blocks={pages}
          events={events}
          onReady={() => {}}
          onOutlineChange={() => {}}
        />,
      ),
    );
    const pane = host.querySelector<HTMLElement>(".translation-document")!;
    const rows = () =>
      Array.from(pane.querySelectorAll<HTMLElement>("[data-virtual-row]"));
    const entry = (target: Element, height: number) =>
      ({
        target,
        contentRect: new DOMRect(0, 0, 376, height),
      }) as ResizeObserverEntry;
    const measure = async () => {
      const mounted = rows();
      for (const row of mounted)
        Object.defineProperty(row.firstElementChild!, "offsetHeight", {
          value: 48,
          configurable: true,
        });
      const resize = batchResize.get(mounted[0])!;
      await act(async () =>
        resize(
          [entry(pane, 900), ...mounted.map((row) => entry(row, 68))],
          {} as ResizeObserver,
        ),
      );
      return resize;
    };
    expect(pane.scrollTop).toBe(0);
    await measure();
    expect(pane.scrollTop).toBe(0);
    const track = rows()[0].parentElement!;
    expect(parseFloat(track.style.height)).toBeLessThan(6800);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120);
    });
    expect(parseFloat(track.style.height)).toBe(6800);
    expect(pane.scrollTop).toBe(0);
    const resize = await measure();
    expect(pane.scrollTop).toBe(0);
    await act(async () => {
      pane.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
      pane.scrollTop = 3000;
      pane.dispatchEvent(new Event("scroll"));
    });
    await measure();
    const above = rows()[0];
    expect(parseFloat(above.style.top)).toBeLessThan(pane.scrollTop);
    const before = pane.scrollTop;
    await act(async () => resize([entry(above, 147.5)], {} as ResizeObserver));
    expect(pane.scrollTop).toBeCloseTo(before + 79.5);
  } finally {
    bounds.mockRestore();
    vi.useRealTimers();
  }
});

it("preserves the independent translation content center through a divider drag and late resize batch", async () => {
  const bounds = { x: 0, y: 0, width: 1, height: 1 };
  await renderView(defaultTheme, [
    { id: "forty", page: 42, label: "text", text: "forty", bounds },
    { id: "later", page: 500, label: "text", text: "later", bounds },
  ]);
  await click("对照");
  await click("关闭同步滚动");
  const { pane, block } = translationGeometry();
  const first = block.parentElement!,
    second = pane.querySelector<HTMLElement>('[data-virtual-row="forty"]')!;
  const entry = (target: Element, width: number, height: number) =>
    ({
      target,
      contentRect: new DOMRect(0, 0, width, height),
    }) as ResizeObserverEntry;
  const resize = (entries: ResizeObserverEntry[]) =>
    batchResize.get(first)!(entries, {} as ResizeObserver);
  await act(async () =>
    resize([entry(first, 600, 200), entry(second, 600, 400)]),
  );
  await act(async () => {
    pane.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
    pane.scrollTop = 600;
    pane.dispatchEvent(new Event("scroll"));
    await new Promise(requestAnimationFrame);
  });
  await act(async () => {
    host
      .querySelector(".translation-source")!
      .dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
    fixture.events!.readingAnchor?.({ blockId: "later", fraction: 0.5 });
  });
  const original = batchResize.get(first);
  vi.useFakeTimers();
  try {
    await act(async () => {
      for (let w = 600; w > 500; w--) resize([entry(pane, w, 600)]);
      resize([entry(first, 501, 300), entry(second, 501, 800)]);
    });
    expect(pane.scrollTop).toBeCloseTo(800);
    expect(batchResize.get(first)).toBe(original);
    await act(async () => vi.advanceTimersByTimeAsync(150));
    await act(async () =>
      resize([entry(first, 501, 300), entry(second, 501, 800)]),
    );
    expect(pane.scrollTop).toBeCloseTo(800);
  } finally {
    vi.useRealTimers();
  }
});

it("resolves duplicate chapter citations before mounting the linked remote entry", async () => {
  const bounds = { x: 0, y: 0, width: 1, height: 1 };
  const ref = {
    id: "first",
    page: 2,
    label: "reference_content",
    text: "[7] First.",
    bounds,
  };
  fixture.translations[0].target = "Prior work [7].";
  await renderView(defaultTheme, [
    ref,
    ...Array.from({ length: 300 }, (_, i) => ({
      id: "gap" + i,
      page: i + 3,
      label: "text",
      text: "gap",
      bounds,
    })),
    { ...ref, id: "second", page: 500, text: "[7] Second." },
  ]);
  await click("译文");
  expect(host.querySelector('[data-reader-row="second"]')).toBeNull();
  adapter.resolveCitation = vi.fn(async () => ({
    type: "pdf" as const,
    page: 500,
    x: 0,
    y: 0,
  }));
  try {
    await act(async () =>
      host
        .querySelector<HTMLAnchorElement>("[data-translation-block] a")!
        .click(),
    );
    expect(adapter.resolveCitation).toHaveBeenCalled();
    expect(fixture.ready!.getLocation()).toMatchObject({
      page: 500,
      reflowPosition: { blockId: "second" },
    });
    expect(host.querySelector('[data-reader-row="second"]')).toBeTruthy();
  } finally {
    delete adapter.resolveCitation;
  }
});

it("copies and annotates a virtual bilingual span including a detached caption", async () => {
  const bounds = { x: 0, y: 0, width: 1, height: 0.1 };
  const blocks: PDFBlock[] = Array.from({ length: 200 }, (_, i) => ({
    id: "row" + i,
    page: i + 2,
    bounds,
    label: "text",
    text: "Source " + i + ".",
  }));
  blocks[100] = {
    ...blocks[100],
    label: "image",
    text: "OCR noise",
    image: "figure.png",
    caption: "Figure 7. Offscreen caption.",
  };
  await renderView(defaultTheme, blocks);
  await click("重排");
  await act(async () =>
    fixture.push!({
      event: "snapshot",
      data: [
        fixture.translations[0],
        {
          blockId: "row100",
          sourceHash: "figure",
          status: "complete",
          target: "图七。",
        },
      ],
    }),
  );
  const pane = host.querySelector<HTMLElement>(".translation-document")!;
  const start = pane.querySelector('[data-translation-block="p1-b1"]')!;
  const selected = window.getSelection()!;
  const range = document.createRange();
  range.selectNodeContents(start);
  selected.removeAllRanges();
  selected.addRange(range);
  await act(async () => {
    pane.scrollTop = 100000;
    pane.dispatchEvent(new Event("scroll"));
  });
  expect(pane.querySelector('[data-reader-row="row100"]')).toBeNull();
  const end = pane.querySelector('[data-reflow-source="row199"]')!;
  range.setEnd(end.firstChild!, 6);
  Object.assign(range, { getBoundingClientRect: () => new DOMRect() });
  const setData = vi.fn();
  const event = Object.assign(
    new Event("copy", { bubbles: true, cancelable: true }),
    { clipboardData: { setData } },
  );
  document.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  const text = setData.mock.calls[0][1];
  expect(text).toContain("Figure 7. Offscreen caption.");
  expect(text).toContain("图七。");
  expect(text).not.toContain("OCR noise");
  expect(text).toContain("Source 98.");
  await act(async () =>
    end.dispatchEvent(new MouseEvent("pointerup", { bubbles: true })),
  );
  const parts = fixture.ready!.getSelection()!.parts!;
  expect(
    parts[0].location.sourceAnchors?.some((a) => a.blockId === "row100"),
  ).toBe(true);
  expect(
    parts[1].location.translation?.ranges?.some((a) => a.blockId === "row100"),
  ).toBe(true);
});

it.each(["reflow", "translation"] as const)(
  "leases an unparsed %s destination without saving a substitute, then follows its exact coordinates",
  async (mode) => {
    const pages = Array.from({ length: 9 }, (_, i) => textPage(i + 2));
    adapter.getPageCount = () => 1000;
    try {
      await renderView(defaultTheme, pages);
      await click(mode === "reflow" ? "重排" : "译文");
      events.location.mockClear();
      await act(async () =>
        fixture.ready!.goTo({ type: "pdf", page: 500, y: 0.04 }),
      );
      await renderView(defaultTheme, [...pages, textPage(800)]);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 120));
      });
      expect(api.setReadingFocus).toHaveBeenLastCalledWith(
        expect.objectContaining({ documentId: "doc", page: 500 }),
      );
      expect(events.location).not.toHaveBeenCalled();
      await renderView(defaultTheme, [...pages, textPage(500), textPage(800)]);
      expect(events.location).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          page: 500,
          y: 0.04,
          reflowPosition: { page: 500, blockId: "p500" },
        }),
        0.5,
      );
      expect(fixture.ready!.getLocation().page).toBe(500);
    } finally {
      delete adapter.getPageCount;
    }
  },
);

it("retains page-only progress in a gap and lets a later search supersede it", async () => {
  await act(async () => root.unmount());
  root = createRoot(host);
  const progress = { type: "pdf" as const, page: 500 };
  const show = (...pages: number[]) =>
    renderReflowView(
      defaultTheme,
      pages.map(textPage),
      [],
      undefined,
      progress,
    );
  events.location.mockClear();
  await show(10, 800);
  expect(events.location).not.toHaveBeenCalled();
  await act(async () =>
    fixture.ready!.focusLocation!({ type: "pdf", page: 600, quote: "match" }),
  );
  await show(10, 500, 800);
  expect(events.location).not.toHaveBeenCalled();
  await show(10, 500, 600, 800);
  expect(events.location).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ page: 600, reflowBlockId: "p600" }),
    expect.any(Number),
  );
});

async function showBook(pages: number[], active = true) {
  await act(async () =>
    root.render(
      <ControlledPDFReadingView
        key="background-book"
        initialMode="reflow"
        active={active}
        document={{ id: "book", type: "pdf", byChapter: true } as Document}
        theme={defaultTheme}
        annotations={[]}
        blocks={pages.map(textPage)}
        events={events}
        onReady={(reader) => {
          fixture.ready = reader;
        }}
        onOutlineChange={() => {}}
      />,
    ),
  );
}

it("keeps a pending book jump across tab suspension and ignores an earlier page arriving in the background", async () => {
  await showBook([1, 10]);
  events.location.mockClear();
  await act(async () => fixture.ready!.goTo({ type: "pdf", page: 500 }));
  await act(async () => fixture.ready!.goTo({ type: "pdf", page: 700 }));
  await showBook([1, 10, 500], false);
  await showBook([1, 10, 500]);
  expect(api.setReadingFocus).toHaveBeenLastCalledWith(
    expect.objectContaining({ documentId: "book", page: 700 }),
  );
  expect(events.location).not.toHaveBeenCalled();
  await showBook([1, 10, 500, 700]);
  expect(events.location).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ page: 700, reflowBlockId: "p700" }),
    expect.any(Number),
  );
});

it("uses a nearby page only after confirming a missing book page is parsed and still has no blocks", async () => {
  const status = {
    key: "pages:500-500",
    title: "",
    total: 0,
    complete: 0,
    pending: 0,
    running: 0,
    failed: 0,
    idle: 0,
    unparsed: 0,
    parsing: false,
  };
  vi.mocked(api.chapterTranslationStatus)
    .mockResolvedValueOnce({ ...status, unparsed: 1 })
    .mockResolvedValueOnce(status);
  await showBook([1, 10]);
  events.location.mockClear();
  await act(async () => fixture.ready!.goTo({ type: "pdf", page: 500 }));
  expect(events.location).not.toHaveBeenCalled();
  expect(api.blocks).not.toHaveBeenCalled();
  await showBook([1, 10, 501]);
  expect(api.blocks).toHaveBeenCalledOnce();
  expect(events.location).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ page: 501, reflowBlockId: "p501" }),
    expect.any(Number),
  );
});

it.each(["cold", "switch", "focus"])(
  "resolves missing text destinations before publishing progress (%s)",
  async (path) => {
    const bounds = { x: 0, y: 0, width: 1, height: 0.1 };
    const blocks = [
      { id: "empty", page: 41, label: "reference_content", text: "  ", bounds },
      { id: "next", page: 42, label: "text", text: "Next", bounds },
    ];
    const location = { type: "pdf" as const, page: 41, y: 0.8 };
    if (path === "cold") {
      await act(async () => root.unmount());
      root = createRoot(host);
      await renderReflowView(defaultTheme, blocks, [], undefined, location);
    } else {
      await renderView(defaultTheme, blocks);
      if (path === "switch") {
        await act(async () => fixture.events!.location(location, 0.5));
        expect(events.location).toHaveBeenLastCalledWith(location, 0.5);
      }
      await click("重排");
    }
    await act(async () => {
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    });
    if (path === "focus")
      await act(async () => fixture.ready!.focusBlock!("empty", "source"));
    expect(fixture.ready!.getLocation()).toMatchObject({
      page: 42,
      reflowBlockId: "next",
    });
    expect(events.location).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: 42, reflowBlockId: "next" }),
      expect.any(Number),
    );
  },
);

it("compensates an OCR SSE resize above the viewport without moving the reading anchor", async () => {
  const bounds = { x: 0, y: 0, width: 1, height: 1 };
  const math = {
    id: "math",
    page: 2,
    label: "text",
    text: "Let R3.",
    ocr: true,
    image: "crop.png",
    bounds,
  };
  await renderView(defaultTheme, [
    math,
    { ...math, id: "reading", page: 3, text: "Stable." },
  ]);
  await click("对照");
  await click("关闭同步滚动");
  const { pane, block } = translationGeometry();
  const first = block.parentElement!;
  const row = (id: string) =>
    pane.querySelector<HTMLElement>('[data-virtual-row="' + id + '"]')!;
  const changed = row("math"),
    stable = row("reading");
  const observe = batchResize.get(first)!;
  const entry = (target: Element, height: number) =>
    ({
      target,
      contentRect: new DOMRect(0, 0, 600, height),
    }) as ResizeObserverEntry;
  await act(async () =>
    observe(
      [entry(first, 200), entry(changed, 100), entry(stable, 600)],
      {} as ResizeObserver,
    ),
  );
  await act(async () => {
    pane.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
    pane.scrollTop = 900;
    pane.dispatchEvent(new Event("scroll"));
    await new Promise(requestAnimationFrame);
  });
  const pixel = () => parseFloat(stable.style.top) - pane.scrollTop;
  const before = pixel();
  fixture.renderMarkdown.mockClear();
  const data = {
    blockId: "math",
    sourceHash: "h",
    status: "pending" as const,
    target: "",
    ocrText: String.raw`Let \(R^3\).`,
  };
  await act(async () => {
    fixture.push!({ event: "translation", data });
    await new Promise(requestAnimationFrame);
  });
  expect(changed.querySelector("[data-tex]")).toBeTruthy();
  expect(row("reading")).toBe(stable);
  expect(batchResize.get(changed)).toBe(observe);
  expect(fixture.renderMarkdown.mock.calls.map(([text]) => text)).toEqual([
    data.ocrText,
  ]);
  expect(pixel()).toBe(before);
  await act(async () => observe([entry(changed, 237.5)], {} as ResizeObserver));
  expect(pane.scrollTop).toBeCloseTo(1037.5);
  expect(pixel()).toBeCloseTo(before);
  await act(async () => observe([entry(changed, 237.5)], {} as ResizeObserver));
  expect(pixel()).toBeCloseTo(before);
});
