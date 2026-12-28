import type { PDFBlock } from "./processing";

const number = String.raw`(?:[Ss]?\d+(?:\.\d+)*|[零〇一二三四五六七八九十百两]+)`;
export const tableCaption = /^(?:table|表)/i;
export const figureIdentifier = String.raw`(?:\bfig(?:ure)?\.?\s*|图\s*)(?:\[\s*(${number})\s*\]|［\s*(${number})\s*］|(${number}))`;
// A whole-figure title ends its identifier before any panel description.
// Do not backtrack to "2" when a mention starts with "Fig. 2.1(b)".
export const mainCaption = new RegExp(
  String.raw`^(?:(?:supplement(?:ary|al)\s+)?${figureIdentifier}|(?:fig(?:ure)?\.?|图)\s*[IVXLCDM]+|(?:table|表)\s*(?:${number}|[IVXLCDM]+))(?=[\s:：]|\.(?!\d)|$)`,
  "i",
);

export const isProse = (label: string) =>
  [
    "text",
    "vertical_text",
    "abstract",
    "paragraph_title",
    "doc_title",
  ].includes(label);

// Keep this classification in sync with the server translation filter.
export function isPDFPageDecoration(
  block: Pick<PDFBlock, "label" | "text" | "bounds">,
): boolean {
  if (
    ["header", "footer", "number", "header_image", "footer_image"].includes(
      block.label,
    )
  )
    return true;
  // Explicit semantic labels take precedence over the pre-parsing fallback.
  if (!["", "text"].includes(block.label)) return false;
  const b = block.bounds;
  return (
    (b.y < 0.1 || b.y + b.height > 0.9) &&
    b.width < 0.18 &&
    b.height < 0.045 &&
    /^(?:page\s+)?[-–—]?\s*(?:\d{1,5}|[ivxlcdm]{1,8})\s*[-–—]?$/i.test(
      block.text.trim(),
    )
  );
}
