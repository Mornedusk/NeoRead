// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import {
  defaultTheme,
  type Document,
  type PDFBlock,
  type ReaderEvents,
} from "@neoread/core";

const engine = vi.hoisted(() => ({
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
    async getTOC() {
      return [];
    }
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
