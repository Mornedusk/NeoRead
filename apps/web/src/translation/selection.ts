import { nativeTranslation, readingTranslation } from "./reflow";
import { formulaCoordinates } from "./formula-coordinates";
import { selectionContext } from "../readers/selection-context";
import type {
  PDFBlock,
  PDFPassage,
  PDFSentenceLink,
  ReaderSelection,
  TranslationBlock,
  TranslationLocation,
} from "@neoread/core";
import { sentenceAnchor } from "@neoread/core";

import { clipRange, sentenceIndexesIn } from "./dom-ranges";

import { logicalSelection, type LogicalSelection } from "./logical-selection";
export function translatedSelection(
  host: HTMLElement,
  range: Range,
  blocks: PDFBlock[],
  translations: TranslationBlock[] | ReadonlyMap<string, TranslationBlock>,
  logical?: LogicalSelection,
) {
  const text: string[] = [];
  const ranges: NonNullable<TranslationLocation["ranges"]> = [];
  const passages: PDFPassage[] = [],
    links: PDFSentenceLink[] = [];
  const byId = Array.isArray(translations)
    ? new Map(translations.map((t) => [t.blockId, t]))
    : translations;
  for (const { block, node, text: part } of (
    logical ?? logicalSelection(host, range, blocks, byId)
  ).target) {
    const translation = readingTranslation(block, byId.get(block.id));
    if (translation?.status !== "complete") continue;
    const clipped = node ? clipRange(node, range) : undefined;
    const targetText = translation.sentences.map((s) => s.target).join("");
    const coordinates = node && formulaCoordinates(node);
    const { start, end, quote } =
      coordinates && clipped
        ? coordinates.project(clipped)
        : { start: 0, end: targetText.length, quote: targetText.trim() };
    if (!quote) continue;
    const sentenceIndexes =
      node && clipped
        ? sentenceIndexesIn(node, clipped)
        : translation.sentences.map((_, i) => i);
    if (!sentenceIndexes.length) continue;
    const native = nativeTranslation(
      block.toc?.title ?? block.text,
      translation,
    );
    const sources = native
      ? sentenceIndexes.map((i) => sentenceAnchor(native.sentences[i]))
      : [block.text];
    text.push(part);
    ranges.push({
      blockId: block.id,
      sourceHash: translation.sourceHash,
      sentenceIndexes,
      recovered: node ? undefined : true,
      wholeSentence:
        !node ||
        clipped?.toString().trim() ===
          sentenceIndexes
            .map(
              (i) =>
                node.querySelector(`[data-sentence="${i}"]`)?.textContent ?? "",
            )
            .join("")
            .trim(),
      sourceText: sources.join(""),
      // Offsets are paragraph-relative: an earlier sentence can move this mark.
      targetText,
      renderedText: coordinates?.text,
      start,
      end,
      quote,
    });
    passages.push({
      blockId: block.id,
      sources,
      sourceOffset: native?.sentences
        .slice(0, sentenceIndexes[0])
        .map(sentenceAnchor)
        .join("")
        .toLowerCase()
        .replace(/[\s\u00ad]/g, "").length,
    });
    links.push({ blockId: block.id, sentenceIndexes });
  }
  if (!ranges.length) return;
  const first = ranges[0],
    block = blocks.find((b) => b.id === first.blockId)!,
    rect = range.getBoundingClientRect();
  const selection: ReaderSelection = {
    context: selectionContext(range, host),
    text: text.join("").trim(),
    anchor: {
      x: (rect.left + rect.right) / 2,
      top: rect.top,
      bottom: rect.bottom,
    },
    location: {
      type: "pdf" as const,
      page: block.page,
      quote: passages.flatMap((p) => p.sources).join(" "),
      rects: [block.bounds],
      translation: {
        blockId: first.blockId,
        sourceHash: first.sourceHash,
        sentenceIndexes: first.sentenceIndexes,
        start: first.start,
        end: first.end,
        ranges,
      },
    },
  };
  return { selection, passages, links };
}
