import { restoredSource, translatedText } from "./reflow";
import { blockAsset } from "../block-content";
import { searchExcerpt } from "../readers/search-excerpt";
import {
  isPDFPageDecoration,
  type PDFBlock,
  type SearchResult,
  type TranslationBlock,
} from "@neoread/core";

/** Search the text shown by the bilingual reader, retaining paragraph anchors. */
export function searchPDFBlocks(
  query: string,
  blocks: PDFBlock[],
  translations: TranslationBlock[],
): SearchResult[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [];
  const translated = new Map(translations.map((item) => [item.blockId, item]));
  const results: SearchResult[] = [];
  for (const block of blocks) {
    if (blockAsset(block) || isPDFPageDecoration(block)) continue;
    const translation = translated.get(block.id);
    const texts = [
      {
        side: "source",
        text: restoredSource(block, translation),
      },
      { side: "translation", text: translatedText(translation) },
    ] as const;
    for (const { side, text } of texts) {
      const lower = text.toLocaleLowerCase();
      let from = 0;
      while (from < lower.length && results.length < 100) {
        const index = lower.indexOf(needle, from);
        if (index < 0) break;
        results.push({
          id: `${block.id}:${side}:${index}`,
          blockId: block.id,
          side,
          excerpt: searchExcerpt(text, index, index + needle.length),
          location: {
            type: "pdf",
            page: block.page,
            quote: query.trim(),
            quoteContext: { text, start: index },
            reflowPosition: { page: block.page, blockId: block.id },
            x: block.bounds.x + block.bounds.width / 2,
            y: block.bounds.y + block.bounds.height / 2,
          },
        });
        from = index + Math.max(1, needle.length);
      }
    }
    if (results.length >= 100) break;
  }
  return results;
}
