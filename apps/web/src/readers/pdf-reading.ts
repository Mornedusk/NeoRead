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

/** Each layout generation memoizes only pages requested by binary search or
 * navigation. A resize invalidates the map in O(1), without reading page boxes. */
export class ScrollGeometry {
  private snapshot?: {
    left: number;
    top: number;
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
        this.snapshot = undefined;
        return;
      }
      this.snapshot = {
        left: view.left,
        top: view.top,
        width: view.width,
        height: view.height,
        clientHeight: host.clientHeight,
        boxes: new Map(),
        rows,
      };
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
        if ("boxes" in view) {
          let box = view.boxes.get(element);
          if (!box) {
            box = position(element, left - view.left, top - view.top);
            view.boxes.set(element, box);
          }
          return box;
        }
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

  private blocked: "source" | "translation" | undefined;
  input(side: "source" | "translation") {
    this.owner = side;
    this.blocked = undefined;
  }
  canFollow(side: "source" | "translation") {
    return this.owner === side && this.blocked !== side;
  }
  following(side: "source" | "translation") {
    this.blocked = side;
  }
}
