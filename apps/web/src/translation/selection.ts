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
import { clipRange, textOffset } from "./dom-ranges";

/** The selected text on one side of an interleaved reflow view. */
export function selectedSideText(
  host: HTMLElement,
  range: Range,
  selector: string,
) {
  return Array.from(host.querySelectorAll<HTMLElement>(selector))
    .flatMap((node) => {
      if (!range.intersectsNode(node)) return [];
      const text = texText(clipRange(node, range)).trim();
      return text ? [text] : [];
    })
    .join("\n\n");
}

export function translatedSelection(
  host: HTMLElement,
  range: Range,
  blocks: PDFBlock[],
  translations: TranslationBlock[],
) {
  const ranges: NonNullable<TranslationLocation["ranges"]> = [];
  const passages: PDFPassage[] = [],
    links: PDFSentenceLink[] = [];
  for (const node of host.querySelectorAll<HTMLElement>(
    "[data-translation-block]",
  )) {
    if (!range.intersectsNode(node)) continue;
    const block = blocks.find((b) => b.id === node.dataset.translationBlock),
      translation = translations.find(
        (t) => t.blockId === block?.id && t.status === "complete",
      );
    if (!block || !translation) continue;
    const clipped = clipRange(node, range);
    const quote = clipped.toString().trim();
    if (!quote) continue;
    const sentenceIndexes = Array.from(
      node.querySelectorAll<HTMLElement>("[data-sentence]"),
    )
      .filter(
        (n) =>
          clipped.intersectsNode(n) &&
          !!clipRange(n, clipped).toString().trim(),
      )
      .map((n) => Number(n.dataset.sentence));
    if (!sentenceIndexes.length) continue;
    const start = textOffset(node, clipped);
    ranges.push({
      blockId: block.id,
      sourceHash: translation.sourceHash,
      sentenceIndexes,
      wholeSentence:
        quote ===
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
      targetText: translation.sentences
        .map((sentence) => sentence.target)
        .join(""),
      renderedText: node.textContent ?? "",
      start,
      end: start + clipped.toString().length,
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
    text: texText(range).trim(),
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
