// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import {
  defaultTheme,
  type Document,
  type PDFBlock,
  type TOCItem,
  type ReaderEvents,
} from "@neoread/core";

const engine = vi.hoisted(() => ({
  toc: vi.fn(async (): Promise<TOCItem[]> => []),
  blocks: vi.fn(),
  events: undefined as ReaderEvents | undefined,
}));
vi.mock("./readers/pdf", () => ({
  PDFReaderAdapter: class {
    constructor(_container: HTMLElement, events: ReaderEvents) {
      engine.events = events;
    }
    async open() {}
    async setTheme() {}
    async highlight() {}
    getTOC = engine.toc;
    setBlocks = engine.blocks;
    async destroy() {}
  },
}));
import { ReaderView } from "./ReaderView";

it("forwards the PDF block events the engine emits", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const events = {
    location: vi.fn(),
    selection: vi.fn(),
    blockHover: vi.fn(),
    blockFocus: vi.fn(),
    blockAction: vi.fn(),
  };
  await act(async () =>
    root.render(
      <ReaderView
        document={{ id: "doc", type: "pdf" } as Document}
        theme={defaultTheme}
        annotations={[]}
        events={events}
        onReady={() => {}}
        onOutlineChange={() => {}}
      />,
    ),
  );
  const block = { id: "e-1", text: "Text." } as PDFBlock;
  engine.events!.blockHover?.(block);
  engine.events!.blockFocus?.(block);
  engine.events!.blockAction?.(block, "copy");
  expect(events.blockHover).toHaveBeenCalledWith(block);
  expect(events.blockFocus).toHaveBeenCalledWith(block);
  expect(events.blockAction).toHaveBeenCalledWith(block, "copy");
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("opens and synchronizes blocks while the outline is pending, ignoring late disposal", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div"),
    root = createRoot(host);
  const ready = vi.fn(),
    outline = vi.fn();
  const render = (blocks: PDFBlock[], id = "doc") =>
    act(async () =>
      root.render(
        <ReaderView
          document={{ id, type: "pdf" } as Document}
          theme={defaultTheme}
          annotations={[]}
          blocks={blocks}
          events={{ location: vi.fn(), selection: vi.fn() }}
          onReady={ready}
          onOutlineChange={outline}
        />,
      ),
    );
  let finish!: (items: TOCItem[]) => void;
  engine.toc.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await render([]);
  expect(ready).toHaveBeenCalledTimes(1);
  expect(host.querySelector(".neoread-loading")).toBeNull();
  const blocks = [{ id: "new" } as PDFBlock];
  await render(blocks);
  expect(engine.blocks).toHaveBeenLastCalledWith(blocks);
  expect(outline).not.toHaveBeenCalled();
  await act(async () => finish([{ label: "Chapter" } as TOCItem]));
  expect(ready).toHaveBeenCalledTimes(1);
  engine.toc.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  expect(outline.mock.calls[0][0][0].label).toBe("Chapter");
  await render([], "other");
  const stale = finish;
  engine.toc.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await render([], "third");
  await act(async () => stale([{ label: "stale" } as TOCItem]));
  expect(outline).toHaveBeenCalledTimes(1);
  await act(async () => root.unmount());
  await act(async () => finish([{ label: "Chapter" } as TOCItem]));
  expect(ready).toHaveBeenCalledTimes(3);
  expect(outline).toHaveBeenCalledTimes(1);
  vi.unstubAllGlobals();
});
