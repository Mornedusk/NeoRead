import { createCanvas, ImageData, type Canvas } from "@napi-rs/canvas";
import { constrainCrop } from "./crop-bounds";
import type { Box, ReadingRegion } from "./layout";
import { recognitionRaster } from "./render-page";

type Size = Pick<Box, "width" | "height">;
type Neighbors = { anchor: Box; siblings: { bounds: Box }[] };

function cropRect(
  { width: pageWidth, height: pageHeight }: Size,
  b: Box,
  padding: number,
  context?: Neighbors,
) {
  const x = Math.max(0, Math.floor(b.x * pageWidth) - padding);
  const right = Math.min(
    pageWidth,
    Math.ceil((b.x + b.width) * pageWidth) + padding,
  );
  const top = Math.max(0, Math.floor(b.y * pageHeight) - padding);
  const bottom = Math.min(
    pageHeight,
    Math.ceil((b.y + b.height) * pageHeight) + padding,
  );
  const padded = {
    ...b,
    y: top / pageHeight,
    height: (bottom - top) / pageHeight,
  };
  const safe = context
    ? constrainCrop(context.anchor, padded, context.siblings)
    : padded;
  // Round inward at sibling edges. Keep integral pixel edges stable across
  // the conversion between normalized page units and raster coordinates.
  const y = Math.max(top, Math.ceil(safe.y * pageHeight - 1e-9));
  const width = right - x,
    height = Math.max(
      1,
      Math.floor((safe.y + safe.height) * pageHeight + 1e-9) - y,
    );
  return { x, y, width, height };
}

function encode(
  { x, y, width, height }: Box,
  source: Canvas | Uint8ClampedArray,
) {
  const crop = createCanvas(width, height);
  try {
    const ctx = crop.getContext("2d");
    if (source instanceof Uint8ClampedArray)
      ctx.putImageData(new ImageData(source, width, height), 0, 0);
    else ctx.drawImage(source, x, y, width, height, 0, 0, width, height);
    return crop.toBuffer("image/png");
  } finally {
    crop.width = crop.height = 1;
  }
}

export function cropPNG(canvas: Canvas, bounds: Box, context?: Neighbors) {
  return encode(cropRect(canvas, bounds, 3, context), canvas);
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
    const page = recognitionRaster(original);
    const clip = cropRect(page, bounds, page.padding, context);
    // Bound extra raster memory and image tokens. For already-large crops,
    // keep the layout pixels instead of downsampling or rendering again.
    if (
      clip.width * clip.height <= 1_000_000 &&
      (page.width > canvas.width || page.height > canvas.height)
    )
      return encode(clip, render(page.width, page.height, clip));
  }
  return cropPNG(canvas, bounds, context);
}
