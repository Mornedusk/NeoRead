import { isReaderScrolling } from "./reader-scroll";
import { PDFViewer, type PDFPageView } from "../pdfjs-viewer";

interface VisiblePages {
  first?: { id: number };
  last?: { id: number };
  views: { view: PDFPageView }[];
}

/** The reader uses one vertical column. Keep the viewport plus one page
 * on each side, regardless of the document length or PDF.js buffer size. */
export class WindowedPDFViewer extends PDFViewer {
  private first = 1;
  private last = Infinity;
  private idle?: number;

  override setDocument(document: Parameters<PDFViewer["setDocument"]>[0]) {
    this.cancelPrefetch();
    this.first = 1;
    this.last = Infinity;
    super.setDocument(document);
  }

  private cancelPrefetch() {
    if (this.idle === undefined) return;
    cancelIdleCallback(this.idle);
    this.idle = undefined;
  }

  override forceRendering(visible = this._getVisiblePages() as VisiblePages) {
    this.cancelPrefetch();
    this.first = visible.first?.id ?? Infinity;
    this.last = visible.last?.id ?? 0;
    for (const page of this.getCachedPageViews()) this.checkRender(page);
    const queue = this.renderingQueue;
    if (!visible.views.length || !queue) return false;
    // Leave page/detail prioritization, continuation and cancellation
    // exceptions to PDF.js. Only speculate after visible work completes.
    if (visible.views.some(({ view }) => !queue.isViewFinished(view)))
      return super.forceRendering(visible);
    // PDF.js calls update once more 100 ms after the last scroll. Keep the
    // queue busy until then: whenIdle() gates text and annotation layers.
    // Base canvases always take priority, even during a fling.
    if (isReaderScrolling(this.container)) return true;
    if (
      visible.views.some(
        ({ view }) => view.detailView && !queue.isViewFinished(view.detailView),
      )
    )
      return super.forceRendering(visible);

    const neighbors = [this.last + 1, this.first - 1];
    if (!this.scroll.down) neighbors.reverse();
    for (const id of neighbors) {
      const view = this.getPageView(id - 1);
      if (!view || queue.isViewFinished(view)) continue;
      this.idle = requestIdleCallback(() => {
        this.idle = undefined;
        if (queue.isViewFinished(view)) return;
        // Give the native queue just this candidate. It loads the page and
        // re-enters forceRendering with the real viewport after drawing.
        const candidate = { id, view };
        super.forceRendering({
          first: candidate,
          last: candidate,
          views: [candidate],
          ids: new Set([id]),
        });
      });
      return true;
    }
    return false;
  }

  // A page may finish loading after a jump. Recheck on pagerender as well
  // as on viewport updates. destroy resets the view to INITIAL, cancels
  // RenderTask and releases both canvases and the page's operator list.
  checkRender(page: PDFPageView) {
    if (page.id == null || (page.id >= this.first && page.id <= this.last))
      return;
    if (page.id < this.first - 1 || page.id > this.last + 1) {
      if (page.renderTask || page.canvas || page.detailView) page.destroy();
    } else if (page.detailView) page.updateVisibleArea(null);
  }
}
