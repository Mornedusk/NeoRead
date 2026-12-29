import type { Annotation, PDFBlock, TranslationBlock } from "@neoread/core";
import { restoredSource } from "./reflow";
import { overlap } from "../readers/pdf-reading";
import {
  resolveSourceSpan,
  pdfSourceRanges,
} from "../readers/pdf-source-ranges";
import { blockTextCoordinates } from "./formula-coordinates";

export function pdfSourceVisible(
  host: HTMLElement,
  pane = host.querySelector(".translation-source"),
) {
  return !host.hasAttribute("data-reflow") && !pane?.hasAttribute("inert");
}
export function pdfSourceMarkRanges(
  annotation: Annotation,
  blocks: PDFBlock[],
  rows: ReadonlyMap<string, HTMLElement>,
  layers: ReadonlyMap<HTMLElement, number>,
  translations: ReadonlyMap<string, TranslationBlock>,
): Range[] {
  const loc = annotation.location;
  if (loc.unresolved || annotation.kind === "bookmark") return [];
  const root = (id: string) =>
    rows.get(id)?.querySelector<HTMLElement>("[data-reflow-source]");
  if (loc.sourceAnchors?.length) {
    return loc.sourceAnchors.flatMap((anchor) => {
      const block = blocks.find(
        (b) => b.page === anchor.page && b.id === anchor.blockId,
      );
      if (
        !block ||
        (anchor.sourceHash &&
          translations.get(block.id)?.sourceHash !== anchor.sourceHash)
      )
        return [];
      const ranges: Range[] = [];
      for (const [layer, page] of layers)
        if (page === anchor.page)
          ranges.push(...pdfSourceRanges(layer, block, anchor));
      const el = root(block.id);
      if (el) {
        const p = blockTextCoordinates(el);
        const span =
          anchor.wholeBlock &&
          anchor.text === anchor.source &&
          anchor.text ===
            restoredSource(
              block,
              translations.get(block.id),
              block.caption?.trim() || block.text,
            )
            ? { start: 0, end: p.text.length }
            : resolveSourceSpan(p.text, anchor);
        if (span) ranges.push(...p.restore(span.start, span.end));
      }
      return ranges;
    });
  }
  if (loc.translation || !loc.quote?.trim() || !loc.rects?.length) return [];
  // A native PDF selection may cross several adjacent paragraphs. Require
  // the entire quote and all of its roots before projecting any part of it.
  const page = blocks.filter((b) => b.page === loc.page);
  const covered = page.filter((b) =>
    loc.rects!.some((rect) => overlap(rect, b.bounds) > 0),
  );
  if (
    !covered.length ||
    page.indexOf(covered.at(-1)!) - page.indexOf(covered[0]) + 1 !==
      covered.length
  )
    return [];
  const parts = [];
  let text = "";
  for (const b of covered) {
    const el = root(b.id);
    if (!el) return [];
    const p = blockTextCoordinates(el);
    parts.push({ p, start: text.length });
    text += p.text;
  }
  const hit = resolveSourceSpan(text, { source: loc.quote });
  if (!hit) return [];
  return parts.flatMap(({ p, start }) =>
    p.restore(
      Math.max(0, hit.start - start),
      Math.min(p.text.length, hit.end - start),
    ),
  );
}
