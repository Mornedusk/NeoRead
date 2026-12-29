import { blockTextCoordinates } from "./formula-coordinates";
import type { Annotation, TranslationBlock } from "@neoread/core";
import { translatedText } from "./reflow";

export function translatedAnnotationRanges(
  rows: ReadonlyMap<string, HTMLElement>,
  annotation: Annotation,
  translations: ReadonlyMap<string, TranslationBlock>,
) {
  const result: { annotation: Annotation; range: Range }[] = [];
  if (annotation.location.unresolved || annotation.kind === "bookmark")
    return result;
  for (const part of annotation.location.translation?.ranges ?? []) {
    const row = translations.get(part.blockId);
    if (
      part.unresolved ||
      !row ||
      row.sourceHash !== part.sourceHash ||
      !translatedText(row)
    )
      continue;
    const node = rows
      .get(part.blockId)
      ?.querySelector<HTMLElement>("[data-translation-block]");
    if (!node || node.dataset.translationBlock !== part.blockId) continue;
    const p = blockTextCoordinates(node);
    let { start, end } = part;
    if (part.wholeBlock) {
      if (part.targetText !== row.target) continue;
      start = 0;
      end = p.text.length;
    } else if (
      start === undefined ||
      end === undefined ||
      p.text !== (part.renderedText ?? part.targetText) ||
      p.text.slice(start, end).trim() !== part.quote.trim()
    ) {
      const quote = part.quote.trim();
      start = p.text.indexOf(quote);
      if (!quote || start < 0 || start !== p.text.lastIndexOf(quote)) continue;
      end = start + quote.length;
    }
    for (const range of p.restore(start, end))
      result.push({ annotation, range });
  }
  return result;
}
