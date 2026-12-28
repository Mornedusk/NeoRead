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
import { texText } from "../chat/tex-text";
import { clipRange, sentenceIndexesIn } from "./dom-ranges";

/** Range endpoints stay mounted. Resolve fully selected rows between them
 * from the same reading order even if they have already left the DOM. */
export function* selectedRows(
  host: HTMLElement,
  range: Range,
  blocks: PDFBlock[],
  selector: string,
) {
  const nodes = [...host.querySelectorAll<HTMLElement>(selector)].filter(
    (node) => range.intersectsNode(node),
  );
  const byId = new Map(
    nodes.map((node) => [
      node.dataset.translationBlock ?? node.dataset.reflowSource,
      node,
    ]),
  );
  const first = nodes[0],
    last = nodes.at(-1);
  if (!first || !last) return;
  const start = blocks.findIndex((b) => byId.get(b.id) === first);
  if (start < 0) return;
  const mounted = new Set(
    Array.from(
      host.querySelectorAll<HTMLElement>("[data-reader-row]"),
      (row) => row.dataset.readerRow,
    ),
  );
  for (let i = start; i < blocks.length; i++) {
    const block = blocks[i],
      node = byId.get(block.id);
    if (node || !mounted.has(block.id)) yield { block, node };
    if (node === last) break;
  }
}
/** The selected text on one side of an interleaved reflow view. */
export function selectedSideText(
  host: HTMLElement,
  range: Range,
  selector: string,
  blocks: PDFBlock[],
  byId: ReadonlyMap<string, TranslationBlock>,
) {
  return [...selectedRows(host, range, blocks, selector)]
    .map(({ block, node }) =>
      node
        ? texText(clipRange(node, range)).trim()
        : selector === "[data-reflow-source]"
          ? block.text
          : byId
              .get(block.id)
              ?.sentences.map((s) => s.target)
              .join(""),
    )
    .filter(Boolean)
    .join("\n\n");
}

export function translatedSelection(
  host: HTMLElement,
  range: Range,
  blocks: PDFBlock[],
  translations: TranslationBlock[] | ReadonlyMap<string, TranslationBlock>,
) {
  const text: string[] = [];
  const ranges: NonNullable<TranslationLocation["ranges"]> = [];
  const passages: PDFPassage[] = [],
    links: PDFSentenceLink[] = [];
  const byId = Array.isArray(translations)
    ? new Map(translations.map((t) => [t.blockId, t]))
    : translations;
  for (const { block, node } of selectedRows(
    host,
    range,
    blocks,
    "[data-translation-block]",
  )) {
    const translation = byId.get(block.id);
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
    text.push(clipped ? texText(clipped) : quote);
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
      sourceText: sentenceIndexes
        .map((i) => sentenceAnchor(translation.sentences[i]))
        .join(""),
      // Offsets are paragraph-relative: an earlier sentence can move this mark.
      targetText,
      renderedText: coordinates?.text,
      start,
      end,
      quote,
    });
    passages.push({
      blockId: block.id,
      sources: sentenceIndexes.map((i) =>
        sentenceAnchor(translation.sentences[i]),
      ),
      sourceOffset: translation.sentences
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
