import { createCanvas, type Canvas } from "@napi-rs/canvas";
import { constrainCrop } from "./crop-bounds";
import type { Box } from "./layout";
export function cropPNG(
  canvas: Canvas,
  b: Box,
  context?: { anchor: Box; siblings: { bounds: Box }[] },
) {
  const x = Math.max(0, Math.floor(b.x * canvas.width) - 3);
  const right = Math.min(
    canvas.width,
    Math.ceil((b.x + b.width) * canvas.width) + 3,
  );
  const top = Math.max(0, Math.floor(b.y * canvas.height) - 3);
  const bottom = Math.min(
    canvas.height,
    Math.ceil((b.y + b.height) * canvas.height) + 3,
  );
  const padded = {
    ...b,
    y: top / canvas.height,
    height: (bottom - top) / canvas.height,
  };
  const safe = context
    ? constrainCrop(context.anchor, padded, context.siblings)
    : padded;
  // Round inward at sibling edges. Keep integral pixel edges stable across
  // the conversion between normalized page units and raster coordinates.
  const y = Math.ceil(safe.y * canvas.height - 1e-9);
  const width = right - x,
    height = Math.max(
      1,
      Math.floor((safe.y + safe.height) * canvas.height + 1e-9) - y,
    );
  const crop = createCanvas(width, height);
  try {
    crop
      .getContext("2d")
      .drawImage(canvas, x, y, width, height, 0, 0, width, height);
    return crop.toBuffer("image/png");
  } finally {
    crop.width = crop.height = 1;
  }
}
