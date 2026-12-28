import type { PDFLocation } from "@neoread/core";

export type Box = NonNullable<PDFLocation["rects"]>[number];
export const overlap = (a: Box, b: Box) =>
  Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));

/** Vertically ordered PDF pages and text rows share the same lower bound.
 * Reuse the winning box within the frame only: late content, zoom and split
 * changes can move everything below a row without resizing those rows. */
export function firstRowBelow<T>(
  rows: readonly T[],
  y: number,
  element: (row: T) => HTMLElement | undefined,
) {
  let lo = 0,
    hi = rows.length;
  let match: { index: number; rect: DOMRect } | undefined;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const rect = element(rows[mid])?.getBoundingClientRect();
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
