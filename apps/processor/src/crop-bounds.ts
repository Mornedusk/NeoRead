import { horizontalOverlap, type Box } from "@neoread/core/pdf";

// Only a sibling in the same column can limit vertical growth. Never
// contract the detector's original box when overlapping labels are nested.
export function constrainCrop(
  anchor: Box,
  proposed: Box,
  siblings: { bounds: Box }[],
): Box {
  // Page coordinates are normalized to [0, 1]. Allow one rounding
  // unit when comparing an edge reconstructed from origin + extent.
  const tolerance = Number.EPSILON;
  let top = proposed.y,
    bottom = top + proposed.height;
  for (const { bounds: b } of siblings) {
    if (!horizontalOverlap(anchor, b)) continue;
    if (b.y + b.height <= anchor.y + tolerance)
      top = Math.max(top, b.y + b.height);
    if (b.y >= anchor.y + anchor.height - tolerance)
      bottom = Math.min(bottom, b.y);
  }
  return { ...proposed, y: top, height: bottom - top };
}
