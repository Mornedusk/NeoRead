import type { PDFBlock, PDFLocation } from "@neoread/core";
import type { PDFPageProxy } from "../pdfjs";
import { overlap } from "./pdf-reading";

type Anchor = NonNullable<PDFLocation["sourceAnchors"]>[number];
type Evidence = Pick<
  Anchor,
  "source" | "text" | "start" | "end" | "wholeBlock"
>;
// Expand only typographic ligatures, never math letters. Each output unit
// retains both UTF-16 boundaries of the original glyph.
function normalized(value: string) {
  const starts: number[] = [],
    ends: number[] = [];
  let text = "",
    offset = 0;
  for (const c of value) {
    if (!/[\s\u00ad]/u.test(c)) {
      const fragment = /[\ufb00-\ufb06]/.test(c) ? c.normalize("NFKC") : c;
      text += fragment;
      for (let i = 0; i < fragment.length; i++) {
        starts.push(offset);
        ends.push(offset + c.length);
      }
    }
    offset += c.length;
  }
  return { text, starts, ends };
}
function unique(text: string, needle: string) {
  const start = text.indexOf(needle);
  return needle && start >= 0 && start === text.lastIndexOf(needle)
    ? start
    : -1;
}
export function resolveSourceSpan(value: string, anchor: Evidence) {
  const { text: saved, start, end, source } = anchor;
  const { text, starts, ends } = normalized(value);
  const needle = normalized(source).text;
  if (!needle) return;
  let index = -1;
  if (
    saved &&
    start !== undefined &&
    end !== undefined &&
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    start >= 0 &&
    start < end &&
    end <= saved.length &&
    normalized(saved.slice(start, end)).text === needle
  ) {
    const base = unique(text, normalized(saved).text);
    if (base >= 0) index = base + normalized(saved.slice(0, start)).text.length;
  }
  if (index < 0) index = unique(text, needle);
  const stop = index + needle.length;
  if (
    index < 0 ||
    starts[index] === starts[index - 1] ||
    ends[stop - 1] === ends[stop]
  )
    return;
  return { start: starts[index], end: ends[stop - 1] };
}

// Keep PDF.js runs separate. DOM order may interleave columns or contain br.
export function pdfSourceRanges(
  layer: HTMLElement,
  block: PDFBlock,
  anchor: Evidence,
) {
  const page = layer
    .closest<HTMLElement>("[data-page-number]")
    ?.getBoundingClientRect();
  if (!page?.width || !page.height) return [];
  const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
  const runs: { node: Node; start: number; end: number }[] = [];
  let text = "";
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const r = node.parentElement?.getBoundingClientRect();
    if (!r?.width || !r.height) continue;
    const rect = {
      x: (r.left - page.left) / page.width,
      y: (r.top - page.top) / page.height,
      width: r.width / page.width,
      height: r.height / page.height,
    };
    // Layout clipping can bisect the final baseline. Keep intersecting
    // runs in the same column, then require the entire excerpt to match.
    const center = rect.x + rect.width / 2;
    if (
      center < block.bounds.x ||
      center > block.bounds.x + block.bounds.width ||
      overlap(rect, block.bounds) <= 0
    )
      continue;
    const start = text.length;
    text += node.textContent;
    runs.push({ node, start, end: text.length });
  }
  const span = resolveSourceSpan(text, anchor);
  if (!span) return [];
  return runs.flatMap(({ node, start, end }) => {
    const a = Math.max(start, span.start),
      b = Math.min(end, span.end);
    if (a >= b) return [];
    const range = document.createRange();
    range.setStart(node, a - start);
    range.setEnd(node, b - start);
    return [range];
  });
}

type Quad = [number, number, number, number, number, number, number, number];
export async function sourceQuads(
  page: PDFPageProxy,
  anchor: Anchor,
): Promise<Quad[]> {
  const block = anchor.bounds;
  const viewport = page.getViewport({ scale: 1 });
  const content = await page.getTextContent();
  type Glyphs = {
    start: number;
    text: string;
    transform: number[];
    width: number;
    height: number;
  };
  const items: Glyphs[] = [];
  let text = "";
  for (const item of content.items) {
    if (!("str" in item) || !item.str.trim()) continue;
    const [a, b, , , e, f] = item.transform;
    // Only horizontal text is placed; rotated runs keep their block untouched.
    if (Math.abs(b) > 1e-3 || a <= 0) continue;
    const [cx, cy] = viewport.convertToViewportPoint(
      e + item.width / 2,
      f + item.height / 2,
    );
    const x = cx / viewport.width,
      y = cy / viewport.height;
    if (
      x < block.x ||
      x > block.x + block.width ||
      y < block.y ||
      y > block.y + block.height
    )
      continue;
    const value = item.str;
    items.push({
      start: text.length,
      text: value,
      transform: item.transform,
      width: item.width,
      height: item.height,
    });
    text += value;
  }
  const range = resolveSourceSpan(text, anchor);
  if (!range) return [];
  const quads: Quad[] = [];
  for (const item of items) {
    const from = Math.max(range.start, item.start) - item.start;
    const to = Math.min(range.end, item.start + item.text.length) - item.start;
    if (to <= from) continue;
    const [, , , d, e, f] = item.transform;
    const per = item.width / item.text.length;
    const left = e + from * per,
      right = e + to * per;
    const height = item.height || Math.abs(d);
    const bottom = f - height * 0.2,
      top = f + height * 0.85;
    quads.push([left, top, right, top, left, bottom, right, bottom]);
  }
  return quads;
}
