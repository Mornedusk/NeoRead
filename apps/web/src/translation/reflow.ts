import type { PDFBlock, TranslationBlock } from "@neoread/core";
import { recognizedText } from "../block-content";
// OCR can emphasize the figure number. The marker belongs to Markdown,
// while the label and following spaces belong to the visible text.
export function captionPrefix(text: string) {
  const match =
    /^(\*\*|__)?((?:fig(?:ure)?\.?|table|图|表)\s*(?:[Ss]?\d+(?:\.\d+)*[a-z]?|[一二三四五六七八九十]+)[.:：、]?)\1(\s*)/i.exec(
      text,
    );
  if (!match) return;
  const [raw, , label, space] = match;
  return { raw, label, space, body: text.slice(raw.length) };
}

export function restoredSource(
  block: Pick<PDFBlock, "text" | "toc">,
  row?: TranslationBlock,
  fallback = block.text,
) {
  return (
    block.toc?.title ?? (row?.sourceMarkdown || recognizedText(row) || fallback)
  );
}
export function translatedText(row?: TranslationBlock) {
  return (row?.status === "complete" || row?.status === "failed") &&
    row.target.trim()
    ? row.target
    : "";
}
export function reflowBlockText(
  block: Pick<PDFBlock, "text" | "toc">,
  translation?: TranslationBlock,
  side: "source" | "target" | "both" = "both",
) {
  const { toc } = block;
  const target = side === "source" ? "" : translatedText(translation);
  const translated = toc && target ? target + " " + toc.page : target;
  if (side === "target" && translated) return translated;
  const source = restoredSource(block, translation);
  const original = toc ? source + " " + toc.page : source;
  return translated ? original + "\n\n" + translated : original;
}
