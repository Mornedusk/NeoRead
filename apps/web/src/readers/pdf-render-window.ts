import { PDFViewer, type PDFPageView } from "pdfjs-dist/web/pdf_viewer.mjs";

interface VisiblePages {
  first?: { id: number };
  last?: { id: number };
}

// The single-column PDF.js queue prefetches one adjacent page. Keep that
// window, but release paused work left behind by a jump before prioritizing
// another render. reset() cancels the RenderTask and restores INITIAL so
// returning pages can draw again. PDFRenderingQueue consumes the cancellation.
export class WindowedPDFViewer extends PDFViewer {
  private first = 1;
  private last = Infinity;

  override forceRendering(visible = this._getVisiblePages() as VisiblePages) {
    this.first = visible.first?.id ?? Infinity;
    this.last = visible.last?.id ?? 0;
    for (const page of this.getCachedPageViews()) this.checkRender(page);
    return super.forceRendering(visible);
  }

  // Loading a page is asynchronous. Its draw may start after the queue has
  // already moved on to another window.
  checkRender(page: PDFPageView) {
    if (page.id == null) return;
    if (page.id >= this.first && page.id <= this.last) return;
    if (
      page.renderTask &&
      (page.id < this.first - 1 || page.id > this.last + 1)
    )
      page.reset();
    else if (page.detailView?.renderTask) page.updateVisibleArea(null);
  }
}
