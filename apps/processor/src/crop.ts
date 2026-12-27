import { createCanvas, type Canvas } from "@napi-rs/canvas";
import type { Box } from "./layout";
export function cropPNG(canvas: Canvas, b: Box) {
  const x = Math.max(0, Math.floor(b.x * canvas.width) - 3),
    y = Math.max(0, Math.floor(b.y * canvas.height) - 3);
  const width = Math.min(
    canvas.width - x,
    Math.ceil(b.width * canvas.width) + 6,
  );
  const height = Math.min(
    canvas.height - y,
    Math.ceil(b.height * canvas.height) + 6,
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
