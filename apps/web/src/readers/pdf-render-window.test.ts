import { expect, it, vi } from "vitest";
import { WindowedPDFViewer } from "./pdf-render-window";
import type { PDFPageView } from "pdfjs-dist/web/pdf_viewer.mjs";
vi.mock("pdfjs-dist/web/pdf_viewer.mjs", () => ({
  PDFViewer: class {
    forceRendering() {
      return true;
    }
  },
}));

it("cancels stale and late draws on a jump, keeping the visible page, prefetch and finished canvases", () => {
  const viewer = new WindowedPDFViewer({
    container: {} as HTMLDivElement,
    eventBus: {} as never,
  });
  const page = (id: number) => {
    const cancel = vi.fn();
    return {
      id,
      cancel,
      renderTask: { cancel },
      reset() {
        this.renderTask.cancel();
      },
      detailView: null,
      updateVisibleArea: vi.fn(),
    };
  };
  const previous = page(1),
    current = page(30),
    adjacent = page(31),
    late = page(2),
    cached = { ...page(3), renderTask: null },
    detail = { ...page(4), renderTask: null, detailView: page(4) };
  viewer.getCachedPageViews = () =>
    new Set<unknown>([previous, current, adjacent, cached, detail]);
  viewer.forceRendering({ first: { id: 30 }, last: { id: 30 } });
  expect(previous.cancel).toHaveBeenCalledOnce();
  expect(detail.updateVisibleArea).toHaveBeenCalledWith(null);
  expect(current.cancel).not.toHaveBeenCalled();
  expect(adjacent.cancel).not.toHaveBeenCalled();
  viewer.checkRender(late as unknown as PDFPageView);
  expect(late.cancel).toHaveBeenCalledOnce();
});
