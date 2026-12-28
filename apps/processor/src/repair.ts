import type { PDFDocumentProxy } from "pdfjs-dist";
import type { Box } from "./layout";
import { fixedText } from "./layout-text";
import { extractTextSpans } from "./text";
import { orderPageBlocks } from "./reading-order";
export interface CachedBlock {
  id: string;
  page: number;
  label: string;
  bounds: Box;
  text: string;
  mathText?: string;
  image?: string;
  caption?: string;
}
export async function repairTextBlocks(
  pdf: PDFDocumentProxy,
  blocks: CachedBlock[],
) {
  const repaired: CachedBlock[] = [],
    unmatched = new Map<number, string>();
  const pages = [...new Set(blocks.map((b) => b.page))].sort((a, b) => a - b);
  for (const number of pages) {
    const page = await pdf.getPage(number),
      viewport = page.getViewport({ scale: 1 });
    const scale = Math.min(
      2,
      Math.sqrt(4_000_000 / (viewport.width * viewport.height)),
    );
    const original = blocks.filter((b) => b.page === number);
    const spans = await extractTextSpans(page, scale);
    // Scans are unchanged: do not erase existing text when extraction has no evidence.
    if (!spans.length) {
      repaired.push(...orderPageBlocks(original));
      continue;
    }
    const assigned = fixedText(original, spans);
    repaired.push(
      ...orderPageBlocks(
        original.map(({ text: _text, mathText: _mathText, ...fixed }, i) => ({
          ...fixed,
          ...assigned.fields[i],
        })),
      ),
    );
    if (assigned.unmatched) unmatched.set(number, assigned.unmatched);
    page.cleanup();
  }
  return { blocks: repaired, unmatched };
}
