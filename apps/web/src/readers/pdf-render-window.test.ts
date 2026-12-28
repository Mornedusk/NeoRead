import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { recordScroll } from "./reader-scroll";
import { WindowedPDFViewer } from "./pdf-render-window";
import type { PDFPageView } from "../pdfjs-viewer";

const draw = vi.hoisted(() => vi.fn());
const pending = new Map<number, () => void>();
vi.mock("../pdfjs-viewer", () => ({
  PDFViewer: class {
    container = {};
    scroll = { down: true };
    renderingQueue = {
      isViewFinished: (page: { finished: boolean }) => page.finished,
    };
    forceRendering(visible: { first: { id: number } }) {
      draw(visible.first.id);
      return true;
    }
    setDocument() {}
  },
}));

function page(id: number, finished = false) {
  const cancel = vi.fn();
  return {
    id,
    finished,
    cancel,
    renderTask: finished ? null : { cancel },
    canvas: { width: 4096 },
    detailView: null,
    destroy() {
      this.renderTask?.cancel();
      this.canvas.width = 0;
    },
    updateVisibleArea: vi.fn(),
  };
}
const visible = (view: ReturnType<typeof page>) => ({
  first: view,
  last: view,
  views: [{ view: view as unknown as PDFPageView }],
});
let viewer: WindowedPDFViewer;
beforeEach(() => {
  draw.mockClear();
  vi.stubGlobal("requestIdleCallback", (fn: () => void) => {
    pending.set(1, fn);
    return 1;
  });
  vi.stubGlobal("cancelIdleCallback", (id: number) => pending.delete(id));
  viewer = new WindowedPDFViewer({
    container: {} as HTMLDivElement,
    eventBus: {} as never,
  });
  viewer.getCachedPageViews = () => new Set();
});
afterEach(() => {
  pending.clear();
  vi.unstubAllGlobals();
});

it("cancels stale and late draws and releases distant backing stores on a jump", () => {
  const previous = page(1),
    current = page(30),
    adjacent = page(31),
    late = page(2),
    cached = page(3, true),
    detail = { ...page(29, true), detailView: page(29) };
  viewer.getCachedPageViews = () =>
    new Set<unknown>([previous, current, adjacent, cached, detail]);
  viewer.forceRendering(visible(current));
  expect(draw).toHaveBeenCalledExactlyOnceWith(30);
  expect(previous.cancel).toHaveBeenCalledOnce();
  expect(detail.updateVisibleArea).toHaveBeenCalledWith(null);
  expect(cached.canvas.width).toBe(0);
  expect(current.cancel).not.toHaveBeenCalled();
  expect(adjacent.cancel).not.toHaveBeenCalled();
  viewer.checkRender(late as unknown as PDFPageView);
  expect(late.cancel).toHaveBeenCalledOnce();
});

it("renders both neighbors in separate idle periods only after the viewport", () => {
  const pages = [page(1), page(2), page(3)];
  viewer.getPageView = (index: number) => pages[index];
  const viewport = visible(pages[1]);
  viewer.forceRendering(viewport);
  expect(pending.size).toBe(0);
  pages[1].finished = true;
  viewer.forceRendering(viewport);
  expect(draw).toHaveBeenCalledTimes(1);
  pending.get(1)!();
  pages[2].finished = true;
  viewer.forceRendering(viewport);
  pending.get(1)!();
  expect(draw.mock.calls.flat()).toEqual([2, 3, 1]);
});

it("keeps visible canvases live but holds idle layers, detail tiles and neighbors until quiet", () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(1);
  try {
    const current = page(3);
    const viewport = visible(current);
    viewer.getPageView = (index: number) => page(index + 1);
    recordScroll(viewer.container);
    viewer.forceRendering(viewport);
    expect(draw).toHaveBeenCalledExactlyOnceWith(3);
    current.finished = true;
    expect(viewer.forceRendering(viewport)).toBe(true);
    expect(pending.size).toBe(0);
    Object.assign(current, { detailView: page(3) });
    viewer.forceRendering(viewport);
    expect(draw).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(101);
    viewer.forceRendering(viewport);
    expect(draw).toHaveBeenCalledTimes(2);
    current.detailView = null;
    viewer.forceRendering(viewport);
    expect(pending.size).toBe(1);
  } finally {
    clock.mockRestore();
  }
});

it("withdraws speculative draws on scroll and document detach", () => {
  viewer.getPageView = (index: number) => page(index + 1);
  viewer.forceRendering(visible(page(1, true)));
  expect(pending.size).toBe(1);
  viewer.forceRendering(visible(page(70)));
  expect(pending.size).toBe(0);
  viewer.forceRendering(visible(page(70, true)));
  viewer.setDocument(null as never);
  expect(pending.size).toBe(0);
});
