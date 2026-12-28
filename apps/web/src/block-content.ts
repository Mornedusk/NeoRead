import type { PDFBlock, TranslationBlock } from "@neoread/core";

// OCR crops are inference inputs, never figure assets.
export function blockAsset(block?: Pick<PDFBlock, "image" | "ocr">) {
  return block?.ocr ? undefined : block?.image;
}

export function recognizedText(row?: TranslationBlock) {
  if (
    row &&
    "ocrText" in row &&
    typeof row.ocrText === "string" &&
    row.ocrText.trim()
  )
    return row.ocrText;
}
