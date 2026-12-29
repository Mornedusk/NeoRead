import type { PDFBlock, TranslationBlock } from "@neoread/core";

// OCR crops are inference inputs, never figure assets.
export function blockAsset(block?: Pick<PDFBlock, "image" | "ocr">) {
  return block?.ocr ? undefined : block?.image;
}

export function recognizedText(row?: TranslationBlock) {
  return row?.ocrText?.trim() ? row.ocrText : undefined;
}
