import { createCanvas, ImageData } from "@napi-rs/canvas";
import type { PDFPageProxy } from "pdfjs-dist";
import type { Box } from "@neoread/core/pdf";
import type { PDFiumDocument } from "./pdfium";

const maxRasterEdge = 16384;
// About 1,850 image tokens at 28 × 28 pixels per patch, before grid rounding.
export const maxCropPixels = 1_450_000;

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
export function recognitionRaster(
  { width, height }: Pick<Box, "width" | "height">,
  bounds: Box,
) {
  const edge = Math.max(width, height);
  const raster = (scale: number) => ({
    width: Math.min(maxRasterEdge, Math.ceil(width * scale)),
    height: Math.min(maxRasterEdge, Math.ceil(height * scale)),
    // Preserve the physical margin of three pixels at the 2x layout scale.
    padding: Math.ceil(1.5 * scale),
  });
  // Fit the padded window, including the extra pixel possible when both
  // edges round outwards. Sibling clipping can only shrink this bound.
  const fits = (scale: number) => {
    const page = raster(scale);
    const margin = 2 * page.padding + 1;
    const w = Math.min(
      page.width,
      Math.ceil(bounds.width * page.width) + margin,
    );
    const h = Math.min(
      page.height,
      Math.ceil(bounds.height * page.height) + margin,
    );
    return w * h <= maxCropPixels;
  };
  let low = 0,
    high = Math.min(4, maxRasterEdge / edge);
  if (fits(high)) return raster(high);
  // Solve the area limit on the integer raster grid to within one pixel.
  while ((high - low) * edge > 1) {
    const mid = (low + high) / 2;
    if (fits(mid)) low = mid;
    else high = mid;
  }
  return raster(low);
}
