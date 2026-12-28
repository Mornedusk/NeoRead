import type { PDFLocation } from "@neoread/core";

export type Box = NonNullable<PDFLocation["rects"]>[number];
export const overlap = (a: Box, b: Box) =>
  Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));

type Row = Pick<DOMRect, "top" | "bottom" | "left" | "width" | "height">;
function position(element: HTMLElement, x: number, y: number): Row {
  const r = element.getBoundingClientRect();
  return {
    top: r.top + y,
    bottom: r.bottom + y,
    left: r.left + x,
    width: r.width,
    height: r.height,
  };
}

/** Content coordinates survive scrolling and movement of the entire pane.
 * Resizing any row can move all later rows. Read the column once after
 * layout, before paint; never alternate DOM writes and measurements. */
export class ScrollGeometry {
  private snapshot?: {
    width: number;
    height: number;
    clientHeight: number;
    boxes: Map<HTMLElement, Row>;
    rows: HTMLElement[];
  };
  private observer?: ResizeObserver;
  private frame = 0;
  private measure?: () => void;
  observe(
    host: HTMLElement,
    rows: HTMLElement[],
    options: {
      presentation?: HTMLElement;
      measured?: (boxes: ReadonlyMap<HTMLElement, Row>) => void;
      beforeResize?: () => void;
    } = {},
  ) {
    this.disconnect();
    const measure = () => {
      cancelAnimationFrame(this.frame);
      // A compositor zoom changes the displayed boxes without firing another
      // resize on completion. Never freeze an intermediate transform.
      const transform =
        options.presentation &&
        getComputedStyle(options.presentation).transform;
      if (transform && transform !== "none") {
        this.snapshot = undefined;
        this.frame = requestAnimationFrame(measure);
        return;
      }
      const view = host.getBoundingClientRect();
      if (!view.width || !view.height) {
        if (this.snapshot) options.beforeResize?.();
        this.snapshot = undefined;
        return;
      }
      if (this.snapshot && this.snapshot.width !== view.width)
        options.beforeResize?.();
      const boxes = new Map<HTMLElement, Row>();
      const x = host.scrollLeft - view.left,
        y = host.scrollTop - view.top;
      for (const element of rows) boxes.set(element, position(element, x, y));
      this.snapshot = {
        width: view.width,
        height: view.height,
        clientHeight: host.clientHeight,
        boxes,
        rows,
      };
      options.measured?.(boxes);
    };
    this.measure = measure;
    const observer = new ResizeObserver(measure);
    this.observer = observer;
    observer.observe(host);
    for (const row of rows) observer.observe(row, { box: "border-box" });
  }
  // Insets and zoom can change before the next ResizeObserver delivery.
  invalidate() {
    this.snapshot = undefined;
    cancelAnimationFrame(this.frame);
    if (this.measure) this.frame = requestAnimationFrame(this.measure);
  }
  disconnect() {
    this.measure = undefined;
    cancelAnimationFrame(this.frame);
    this.observer?.disconnect();
    this.observer = undefined;
    this.snapshot = undefined;
  }
  read(host: HTMLElement, live = false) {
    const { scrollTop: top, scrollLeft: left } = host;
    const snapshot = live ? undefined : this.snapshot;
    // Explicit jumps and a mode switch may precede the initial delivery.
    const view = snapshot ?? host.getBoundingClientRect();
    return {
      top,
      left,
      width: view.width,
      height: view.height,
      clientHeight: snapshot?.clientHeight ?? host.clientHeight,
      rows: snapshot?.rows,
      rect: (element: HTMLElement | undefined): Row | undefined => {
        if (!element) return;
        if ("boxes" in view) return view.boxes.get(element);
        return position(element, left - view.left, top - view.top);
      },
    };
  }
}

export function firstRowBelow<T>(
  rows: readonly T[],
  y: number,
  measure: (row: T) => Row | undefined,
) {
  let lo = 0,
    hi = rows.length;
  let match: { index: number; rect: Row } | undefined;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const rect = measure(rows[mid]);
    if (!rect) hi = mid;
    else if (rect.bottom > y) {
      match = { index: mid, rect };
      hi = mid;
    } else lo = mid + 1;
  }
  return match;
}

export class ReadingSync {
  private owner: "source" | "translation" = "source";
  private until = 0;
  private blocked: "source" | "translation" | undefined;
  input(side: "source" | "translation") {
    this.owner = side;
    this.blocked = undefined;
    this.until = 0;
  }
  canFollow(side: "source" | "translation", now = performance.now()) {
    return this.owner === side && !(this.blocked === side && now < this.until);
  }
  following(side: "source" | "translation", now = performance.now()) {
    this.blocked = side;
    this.until = now + 700;
  }
}
