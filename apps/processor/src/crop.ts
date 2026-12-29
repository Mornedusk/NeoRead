import { createCanvas, ImageData, type Canvas } from "@napi-rs/canvas";
import { constrainCrop } from "./crop-bounds";
import type { Box, ReadingRegion } from "./layout";
import { maxCropPixels, recognitionRaster } from "./render-page";

type Size = Pick<Box, "width" | "height">;
type Neighbors = { anchor: Box; siblings: { bounds: Box }[] };

// Reconstructing a normalized edge can put an integral pixel just above
// or below its grid line (e.g. (0.05 + 0.5) * 1600).
const floorPixel = (value: number) => Math.floor(value + 1e-9);
const ceilPixel = (value: number) => Math.ceil(value - 1e-9);

function cropRect(
  { width: pageWidth, height: pageHeight }: Size,
  b: Box,
  padding: number,
  context?: Neighbors,
) {
  const left = Math.max(0, floorPixel(b.x * pageWidth) - padding);
  const right = Math.min(
    pageWidth,
    ceilPixel((b.x + b.width) * pageWidth) + padding,
  );
  const top = Math.max(0, floorPixel(b.y * pageHeight) - padding);
  const bottom = Math.min(
    pageHeight,
    ceilPixel((b.y + b.height) * pageHeight) + padding,
  );
  const padded = {
    x: left / pageWidth,
    width: (right - left) / pageWidth,
    y: top / pageHeight,
    height: (bottom - top) / pageHeight,
  };
  const safe = context
    ? constrainCrop(context.anchor, padded, context.siblings)
    : padded;
  // Round inward at sibling edges.
  const x = Math.max(left, ceilPixel(safe.x * pageWidth)),
    y = Math.max(top, ceilPixel(safe.y * pageHeight));
  const width = Math.max(1, floorPixel((safe.x + safe.width) * pageWidth) - x),
    height = Math.max(1, floorPixel((safe.y + safe.height) * pageHeight) - y);
  return { x, y, width, height };
}

function encode(
  { x, y, width, height }: Box,
  source: Canvas | Uint8ClampedArray,
  scale = 1,
) {
  const crop = createCanvas(
    Math.floor(width * scale),
    Math.floor(height * scale),
  );
  try {
    const ctx = crop.getContext("2d");
    if (source instanceof Uint8ClampedArray)
      ctx.putImageData(new ImageData(source, width, height), 0, 0);
    else
      ctx.drawImage(source, x, y, width, height, 0, 0, crop.width, crop.height);
    return crop.toBuffer("image/png");
  } finally {
    crop.width = crop.height = 1;
  }
}

export function cropPNG(
  canvas: Canvas,
  bounds: Box,
  context?: Neighbors,
  maxPixels = Infinity,
) {
  const clip = cropRect(canvas, bounds, 3, context);
  const scale = Math.min(1, Math.sqrt(maxPixels / (clip.width * clip.height)));
  return encode(clip, canvas, scale);
}

export function blockPNG(
  {
    canvas,
    original,
    render,
  }: {
    canvas: Canvas;
    original: Size;
    render(width: number, height: number, clip: Box): Uint8ClampedArray;
  },
  block: ReadingRegion,
  siblings: ReadingRegion[],
) {
  const bounds = block.cropBounds ?? block.bounds;
  const context = block.ocr ? { anchor: block.bounds, siblings } : undefined;
  if (
    block.ocr ||
    ["display_formula", "inline_formula", "table"].includes(block.label)
  ) {
    const page = recognitionRaster(original, bounds);
    if (page.width > canvas.width || page.height > canvas.height) {
      const clip = cropRect(page, bounds, page.padding, context);
      return encode(clip, render(page.width, page.height, clip));
    }
    // Full-page scans may already exceed the recognition budget at layout DPI.
    return cropPNG(canvas, bounds, context, maxCropPixels);
  }
  return cropPNG(canvas, bounds, context);
}
