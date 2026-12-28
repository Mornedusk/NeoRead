import { passageText } from "../readers/pdf-sentence-matching";
import { blockAsset } from "../block-content";
import type { Annotation, PDFBlock, ReaderAdapter } from "@neoread/core";
import { overlap } from "../readers/pdf-reading";
import { textRange } from "./annotations";
import {
  compact,
  hasReflowSource,
  reflowSourceElement,
  sentenceNodes,
  sentenceText,
} from "./reflow";
import { spanRanges } from "./reflow-alignment";
import { reflowMarkRanges, reflowQuoteRanges } from "./reflow-marks";

export function pdfSourceVisible(
  host: HTMLElement,
  pane = host.querySelector(".translation-source"),
) {
  return !host.hasAttribute("data-reflow") && !pane?.hasAttribute("inert");
}

/**
 * Ranges of a saved PDF source mark in the source text shown now. A mark made
 * in reflowed text carries paragraph anchors, one made in the PDF text layer
 * only page rectangles; either may be shown in the other view.
 */
export function pdfSourceMarkRanges(
  host: HTMLElement,
  annotation: Annotation,
  blocks: PDFBlock[],
  engine: ReaderAdapter,
  showPDF = pdfSourceVisible(host),
): Range[] {
  const location = annotation.location;
  if (
    annotation.kind === "bookmark" ||
    (location.translation && !location.sourceAnchors?.length)
  )
    return [];
  function anchorText(block: PDFBlock) {
    if (blockAsset(block)) return block.caption ?? block.text;
    if (block.text.trim() || !block.ocr) return block.text;
    const node = reflowSourceElement(host, block.id);
    return node ? sentenceNodes(node).map(sentenceText).join("") : "";
  }
  const passages = (location.sourceAnchors ?? []).flatMap((anchor) => {
    const candidates = blocks.filter(
      (block) =>
        block.page === anchor.page &&
        (compact(anchorText(block)).includes(compact(anchor.source)) ||
          (!!block.toc &&
            compact(block.toc.title).includes(compact(anchor.source)))),
    );
    const block =
      candidates.find((block) => block.id === anchor.blockId) ??
      (candidates.length === 1 ? candidates[0] : undefined);
    if (!block) return [];
    const native = anchorText(block);
    const { start, end, text, source } = anchor;
    const offset =
      text === native &&
      start !== undefined &&
      end !== undefined &&
      start >= 0 &&
      end <= native.length &&
      passageText(native.slice(start, end)) === passageText(source)
        ? passageText(native.slice(0, start)).length
        : undefined;
    return [
      { blockId: block.id, sources: [source], sourceOffset: offset, anchor },
    ];
  });
  if (!passages.length) {
    // A text-layer mark: find its quote in the reflowed paragraphs under the
    // saved rectangles. The text layer itself is drawn by the PDF adapter.
    if (!location.quote?.trim()) return [];
    const covered = blocks.flatMap((block) =>
      block.page === location.page &&
      hasReflowSource(host, block.id) &&
      (!location.rects?.length ||
        location.rects.some((r) => overlap(r, block.bounds) > 0))
        ? [block.id]
        : [],
    );
    return reflowMarkRanges(host, covered, location.quote);
  }
  const pdf = showPDF ? (engine.sentenceRanges?.(passages) ?? []) : [];
  const rendered = passages.flatMap(({ blockId, anchor }) => {
    const node = reflowSourceElement(host, blockId);
    if (!node) return [];
    let { text, start, end } = anchor;
    const toc = blocks.find((b) => b.id === blockId)?.toc;
    if (toc && text && start !== undefined && end !== undefined) {
      const offset = text.indexOf(toc.title);
      if (offset >= 0) {
        start = Math.max(0, start - offset);
        end = Math.min(toc.title.length, end - offset);
        if (start >= end) return [];
        text = toc.title;
      }
    }
    if (text && start !== undefined && end !== undefined) {
      const exact =
        text === node.textContent ? textRange(node, start, end) : undefined;
      if (exact) return [exact];
      // Preserve the selected occurrence even for repeated words.
      const sentences = sentenceNodes(node);
      const extracted = sentences.map(sentenceText);
      if (text === extracted.join("")) {
        const offset = (n: number) => compact(text.slice(0, n)).length;
        return spanRanges(
          sentences,
          extracted.map(compact),
          offset(start),
          offset(end),
        );
      }
    }
    return reflowQuoteRanges(host, blockId, anchor.source);
  });
  return [...pdf, ...rendered];
}
