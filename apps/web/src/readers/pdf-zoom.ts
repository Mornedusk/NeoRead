import { PDFZoomPreview } from "./pdf-zoom-preview";
import { reducedMotion } from "../motion";
import type { PDFViewer } from "pdfjs-dist/web/pdf_viewer.mjs";
/** Milliseconds without zoom input before the pages take the previewed scale. */
const zoomSettle = 120;
/** Scale ratio of one wheel notch or one key press. */
const zoomStep = 1.1;
/** Milliseconds a whole zoom step eases over instead of cutting to its size. */
const zoomGlide = 80;

export class PDFZoom {
  private zoomPreview: PDFZoomPreview;
  /** The scale a zoom gesture heads to, before PDF.js rounds it. */
  private zoomTarget?: number;
  /** The scale the pages took when the last gesture settled. */
  private zoomCommitted?: number;
  private zoomPoint = { x: 0, y: 0 };
  private zoomSettling?: ReturnType<typeof setTimeout>;
  private zoomWheelAt = 0;

  constructor(
    private container: HTMLElement,
    pages: HTMLElement,
    private viewer: PDFViewer,
    private begin: () => void,
    private end: (applied: boolean) => void,
  ) {
    this.zoomPreview = new PDFZoomPreview(container, pages);
  }
  get active() {
    return this.zoomPreview.active;
  }
  reset() {
    this.zoomTarget = undefined;
    this.settle(false);
  }
  step(command: "in" | "out") {
    const view = this.container.getBoundingClientRect();
    this.zoomTo(
      this.zoomBase() * (command === "in" ? zoomStep : 1 / zoomStep),
      view.left + view.width / 2,
      view.top + view.height / 2,
      true,
    );
  }
  /** The scale the next zoom step starts from. */
  private zoomBase() {
    // A focus or a layout change can rescale the pages between gestures. Keep
    // the fraction PDF.js rounded away only while they still have our scale.
    if (
      !this.zoomPreview.active &&
      this.viewer.currentScale !== this.zoomCommitted
    )
      this.zoomTarget = undefined;
    return this.zoomTarget ?? this.viewer.currentScale;
  }
  /**
   * Shows the pages at `scale` around the client point (`x`, `y`) right away,
   * as a transform of what is painted; `settle` lays them out once the
   * gesture rests. Whole steps glide to their size instead of cutting.
   */
  private zoomTo(scale: number, x: number, y: number, glide: boolean) {
    const target = Math.min(5, Math.max(0.25, scale));
    if (!Number.isFinite(target)) return;
    let page: HTMLElement | undefined;
    if (!this.zoomPreview.active) {
      this.begin();
      page = this.pageAt(x, y);
    }
    this.zoomTarget = target;
    this.zoomPoint = { x, y };
    // PDF.js lays pages out at whole percents; preview the scale it will take.
    this.zoomPreview.show(
      Math.round(target * 100) / 100 / this.viewer.currentScale,
      x,
      y,
      glide && !reducedMotion() ? zoomGlide : 0,
      page,
    );
    clearTimeout(this.zoomSettling);
    this.zoomSettling = setTimeout(this.settle, zoomSettle);
  }
  private pageAt(x: number, y: number) {
    const hit = document
      .elementFromPoint?.(x, y)
      ?.closest<HTMLElement>(".page");
    return hit && this.container.contains(hit)
      ? hit
      : (this.viewer.getPageView(this.viewer.currentPageNumber - 1)?.div as
          HTMLElement | undefined);
  }
  /**
   * Ends a zoom gesture still being previewed: the pages take its scale, with
   * the zoom point where the preview shows it, and the zoom is reported.
   * Without `apply` the preview is dropped for a zoom chosen elsewhere.
   */
  settle = (apply = true) => {
    if (this.zoomSettling === undefined) return;
    clearTimeout(this.zoomSettling);
    this.zoomSettling = undefined;
    if (apply) {
      const { x, y } = this.zoomPoint;
      const ratio = this.zoomPreview.ratio;
      // Measure where the glide ends, not where it is.
      this.zoomPreview.show(ratio, x, y);
      const page = this.pageAt(x, y);
      const shown = page?.getBoundingClientRect();
      this.zoomPreview.clear();
      if (ratio !== 1) this.viewer.updateScale({ scaleFactor: ratio });
      if (page && shown?.width && shown.height) {
        // Page boxes round to whole pixels and the gaps between pages do not
        // scale, so place the page from where the preview showed it.
        const rect = page.getBoundingClientRect();
        this.container.scrollLeft +=
          rect.left + ((x - shown.left) / shown.width) * rect.width - x;
        this.container.scrollTop +=
          rect.top + ((y - shown.top) / shown.height) * rect.height - y;
      }
      this.zoomCommitted = this.viewer.currentScale;
    } else this.zoomPreview.clear();

    this.end(apply);
  };
  wheel(event: WheelEvent, modifierDown: boolean) {
    if (!Number.isFinite(event.deltaY) || event.deltaY === 0) return;
    const gap = event.timeStamp - this.zoomWheelAt;
    this.zoomWheelAt = event.timeStamp;
    const size = Math.abs(event.deltaY);
    let steps: number;
    let notch = false;
    if (
      event.ctrlKey &&
      !event.metaKey &&
      !modifierDown &&
      event.deltaMode === 0
    ) {
      // A pinch follows the fingers: its deltas stay proportional, and one
      // event changes the scale by at most 20%.
      steps =
        (Math.min(100, size) / 100) * (Math.log(1.2) / Math.log(zoomStep));
    } else {
      // A wheel turned with the key held moves in notches, each one step
      // whatever delta the system's wheel acceleration gives it. Windows
      // reports 100 per notch; macOS scales a notch by its speed, leaving a
      // fraction that touch surfaces, which report whole pixels, do not. Their
      // streams, and events too close together to be notches, stay
      // proportional.
      const whole = Number.isInteger(event.deltaY);
      notch = event.deltaMode !== 0 || size >= 100 || (!whole && gap > 20);
      steps = !notch
        ? size / 100
        : whole && event.deltaMode === 0
          ? Math.round(size / 100)
          : 1;
    }
    this.zoomTo(
      this.zoomBase() * zoomStep ** (-Math.sign(event.deltaY) * steps),
      event.clientX,
      event.clientY,
      notch,
    );
  }
}
