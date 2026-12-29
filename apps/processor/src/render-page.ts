import { createCanvas, ImageData } from "@napi-rs/canvas";
import type { PDFPageProxy } from "pdfjs-dist";
import type { PDFiumDocument } from "./pdfium";

const maxRasterEdge = 16384;

/**
 * Shared by layout analysis and visual reading; no layout model is required.
 * PDF.js sizes the page, so the pixels line up with its text coordinates;
 * PDFium draws them.
 */
export function renderPage(
  page: PDFPageProxy,
  pdfium: PDFiumDocument,
  minLongEdge = 0,
) {
  const original = page.getViewport({ scale: 1 });
  const scale = Math.min(
    Math.max(2, minLongEdge / Math.max(original.width, original.height)),
    Math.sqrt(4_000_000 / (original.width * original.height)),
    maxRasterEdge / Math.max(original.width, original.height),
  );
  const viewport = page.getViewport({ scale });
  const width = Math.ceil(viewport.width),
    height = Math.ceil(viewport.height);
  const native = pdfium.loadPage(page.pageNumber);
  try {
    const pixels = native.render(width, height);
    const canvas = createCanvas(width, height);
    canvas
      .getContext("2d")
      .putImageData(new ImageData(pixels, width, height), 0, 0);
    return {
      canvas,
      scale,
      original,
      render: native.render,
      dispose() {
        native.close();
        canvas.width = canvas.height = 1;
      },
    };
  } catch (error) {
    native.close();
    throw error;
  }
}

/** The page transform for recognition only. No full-size bitmap is created. */
export function recognitionRaster({
  width,
  height,
}: {
  width: number;
  height: number;
}) {
  const scale = Math.min(2.5, maxRasterEdge / Math.max(width, height));
  return {
    width: Math.min(maxRasterEdge, Math.ceil(width * scale)),
    height: Math.min(maxRasterEdge, Math.ceil(height * scale)),
    // Preserve the physical margin of three pixels at the 2x layout scale.
    padding: Math.ceil(1.5 * scale),
  };
}
