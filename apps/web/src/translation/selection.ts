import type {
  ReaderSelection,
  TranslationBlock,
  TranslationRange,
  PDFLocation,
} from "@neoread/core";
import { selectionContext } from "../readers/selection-context";
import type { LogicalSelection } from "./logical-selection";
import { translatedText } from "./reflow";

export function readingSelection(
  host: HTMLElement,
  range: Range,
  logical: LogicalSelection,
  translations: ReadonlyMap<string, TranslationBlock>,
): ReaderSelection | undefined {
  const rect = range.getBoundingClientRect();
  const common = {
    context: selectionContext(range, host),
    anchor: {
      x: (rect.left + rect.right) / 2,
      top: rect.top,
      bottom: rect.bottom,
    },
  };
  const parts: ReaderSelection[] = [];
  const anchors = logical.source.map(({ block, text, span }) => ({
    blockId: block.id,
    page: block.page,
    bounds: block.bounds,
    source: text,
    sourceHash: translatedText(translations.get(block.id))
      ? translations.get(block.id)?.sourceHash
      : undefined,
    ...(span
      ? { text: span.rendered, start: span.start, end: span.end }
      : { wholeBlock: true, text }),
  }));
  if (anchors.length) {
    const text = anchors.map((a) => a.source).join("\n\n");
    parts.push({
      ...common,
      text,
      location: {
        type: "pdf",
        page: anchors[0].page,
        quote: text,
        sourceAnchors: anchors,
      },
    });
  }
  const ranges: TranslationRange[] = [];
  let location: PDFLocation | undefined;
  for (const { block, text, span } of logical.target) {
    const row = translations.get(block.id);
    const targetText = translatedText(row);
    if (!row || !targetText) continue;
    location ??= {
      type: "pdf",
      page: block.page,
      rects: [block.bounds],
      translation: { ranges },
    };
    ranges.push({
      blockId: block.id,
      sourceHash: row.sourceHash,
      quote: text,
      targetText,
      ...(span
        ? {
            start: span.start,
            end: span.end,
            renderedText:
              span.rendered !== targetText ? span.rendered : undefined,
          }
        : { wholeBlock: true }),
    });
  }
  if (location)
    parts.push({
      ...common,
      text: ranges.map((r) => r.quote).join("\n\n"),
      location,
    });
  return parts.length > 1
    ? { ...parts[0], text: logical.text, parts }
    : parts[0];
}
