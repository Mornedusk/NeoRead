import { logicalSelection, type LogicalSelection } from "./logical-selection";
import type { PDFBlock, PDFLocation, ReaderSelection } from "@neoread/core";
import { selectionContext } from "../readers/selection-context";
import { texText } from "../chat/tex-text";
import { clipRange, textOffset } from "./dom-ranges";
import { sentenceText, sentenceNodes } from "./reflow";
import { restoredSelection } from "./reflow-alignment";

/**
 * A selection of reflowed PDF source text. Each touched paragraph becomes a
 * source anchor, which the PDF view also resolves in its text layer.
 */
export function reflowSourceSelection(
  host: HTMLElement,
  range: Range,
  blocks: PDFBlock[],
  logical: LogicalSelection = logicalSelection(host, range, blocks, new Map()),
): ReaderSelection | undefined {
  const anchors: NonNullable<PDFLocation["sourceAnchors"]> = [];
  for (const { block, node, source: full } of logical.source) {
    if (!node) {
      if (full)
        anchors.push({
          blockId: block.id,
          source: full,
          page: block.page,
          bounds: block.bounds,
        });
      continue;
    }
    const selected = selectedSource(node, range);
    if (
      block.toc &&
      selected?.start !== undefined &&
      selected.end !== undefined
    ) {
      const offset = block.text.indexOf(block.toc.title);
      if (offset >= 0) {
        selected.text = block.text;
        selected.start += offset;
        selected.end += offset;
      }
    }
    if (selected)
      anchors.push({
        blockId: block.id,
        page: block.page,
        bounds: block.bounds,
        ...selected,
      });
  }
  // Read text keeps restored formulas as TeX; anchors keep extracted text.
  const text = (logical.crossesRows ? logical.text : texText(range)).trim();
  if (!anchors.length || !text) return;
  const rect = range.getBoundingClientRect();
  return {
    context: selectionContext(range, host),
    text,
    anchor: {
      x: (rect.left + rect.right) / 2,
      top: rect.top,
      bottom: rect.bottom,
    },
    location: {
      type: "pdf",
      page: anchors[0].page,
      quote: anchors.map((a) => a.source).join(" "),
      sourceAnchors: anchors,
    },
  };
}

function selectedSource(node: HTMLElement, range: Range) {
  const sentences = sentenceNodes(node);
  if (!sentences.length) sentences.push(node);
  const text = sentences.map(sentenceText).join("");
  let offset = 0,
    start: number | undefined,
    end = 0;
  for (const sentence of sentences) {
    if (range.intersectsNode(sentence)) {
      const clipped = clipRange(sentence, range);
      if (!clipped.collapsed) {
        const from = textOffset(sentence, clipped);
        const span = sentence.dataset.anchor
          ? restoredSelection(sentence, range)
          : { start: from, end: from + clipped.toString().length };
        if (!span) {
          // Inserted punctuation with no native counterpart has no anchor.
          if (/[^\s\p{P}]/u.test(clipped.toString())) return { source: text };
        } else {
          start ??= offset + span.start;
          end = offset + span.end;
        }
      }
    }
    offset += sentenceText(sentence).length;
  }
  if (start === undefined) return;
  const source = text.slice(start, end).trim();
  if (source) return { text, start, end, source };
}
