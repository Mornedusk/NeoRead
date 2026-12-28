import type { PDFBlock } from "@neoread/core";
import { blockRatio } from "./block-images";

export function estimateRow(
  block: PDFBlock,
  width: number,
  font: number,
  line: number,
  columns: 1 | 2,
  pageRatio?: number,
) {
  const heading =
    block.label === "doc_title"
      ? 1.55
      : block.label === "paragraph_title"
        ? 1.2
        : 1;
  const gap = font * (heading > 1 ? 2.5 : 1.25);
  if (
    (block.image && (!block.ocr || !block.text.trim())) ||
    block.label === "display_formula"
  ) {
    return (
      gap + Math.max(font * line, width / blockRatio(block.bounds, pageRatio))
    );
  }
  const chars = Math.max(1, Math.floor(width / (font * heading * 0.56)));
  return (
    gap +
    Math.max(1, Math.ceil((block.toc?.title ?? block.text).length / chars)) *
      font *
      heading *
      line *
      columns
  );
}
/** Zero-based row coordinates over a one-based Fenwick tree. Build in O(n),
 * update and invert prefix sums in O(log n) without reading the DOM. */
export class VirtualRows {
  private tree: Float64Array;
  private heights: Float64Array;
  constructor(heights: number[]) {
    this.heights = Float64Array.from(heights);
    this.tree = new Float64Array(heights.length + 1);
    for (let i = 1; i < this.tree.length; i++) {
      this.tree[i] += heights[i - 1];
      const parent = i + (i & -i);
      if (parent < this.tree.length) this.tree[parent] += this.tree[i];
    }
  }
  get length() {
    return this.heights.length;
  }
  height(i: number) {
    return this.heights[i];
  }
  top(i: number) {
    let result = 0;
    for (; i > 0; i -= i & -i) result += this.tree[i];
    return result;
  }
  at(y: number) {
    let i = 0;
    for (let bit = 1 << (31 - Math.clz32(this.length)); bit > 0; bit >>= 1) {
      const next = i + bit;
      if (next <= this.length && this.tree[next] <= y) {
        i = next;
        y -= this.tree[next];
      }
    }
    return Math.min(i, this.length - 1);
  }
  measure(changes: Iterable<[number, number]>, anchor: number, fraction = 0) {
    let delta = 0;
    for (const [i, height] of changes) {
      if (i < 0 || i >= this.length || height <= 0 || !Number.isFinite(height))
        continue;
      const diff = height - this.heights[i];
      if (!diff) continue;
      this.heights[i] = height;
      if (i < anchor) delta += diff;
      else if (i === anchor) delta += fraction * diff;
      for (let j = i + 1; j < this.tree.length; j += j & -j)
        this.tree[j] += diff;
    }
    return delta;
  }
  window(top: number, height: number, movement = 0) {
    if (!this.length) return { start: 0, end: 0 };
    const extra = Math.min(height * 1.5, Math.abs(movement) * 3);
    return {
      start: Math.max(
        0,
        this.at(top - height * 0.6 - (movement < 0 ? extra : 0)) - 3,
      ),
      end: Math.min(
        this.length,
        this.at(top + height * 1.6 + (movement > 0 ? extra : 0)) + 4,
      ),
    };
  }
}
