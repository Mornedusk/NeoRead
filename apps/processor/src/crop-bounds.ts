import type { Box } from "@neoread/core/pdf";

// Limit growth toward neighbours in the same row or column. Overlapping
// detections (including nested labels) must not shrink the original box.
export function constrainCrop(
  anchor: Box,
  proposed: Box,
  siblings: { bounds: Box }[],
): Box {
  // Page coordinates are normalized to [0, 1]. Allow one rounding
  // unit when comparing an edge reconstructed from origin + extent.
  const tolerance = Number.EPSILON;
  let left = proposed.x,
    right = left + proposed.width,
    top = proposed.y,
    bottom = top + proposed.height;
  for (const { bounds: b } of siblings) {
    const above = b.y + b.height <= anchor.y + tolerance;
    const below = b.y >= anchor.y + anchor.height - tolerance;
    const before = b.x + b.width <= anchor.x + tolerance;
    const after = b.x >= anchor.x + anchor.width - tolerance;
    if (!before && !after) {
      if (above) top = Math.max(top, b.y + b.height);
      if (below) bottom = Math.min(bottom, b.y);
    }
    if (!above && !below) {
      if (before) left = Math.max(left, b.x + b.width);
      if (after) right = Math.min(right, b.x);
    }
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}
