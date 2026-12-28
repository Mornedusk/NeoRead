export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}
export const horizontalOverlap = (a: Box, b: Box) =>
  Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
export function intersection(a: Box, b: Box) {
  return (
    horizontalOverlap(a, b) *
    Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))
  );
}
export function union(boxes: Box[]): Box {
  if (boxes.length === 1) return boxes[0];
  const x = Math.min(...boxes.map((b) => b.x)),
    y = Math.min(...boxes.map((b) => b.y));
  return {
    x,
    y,
    width: Math.max(...boxes.map((b) => b.x + b.width)) - x,
    height: Math.max(...boxes.map((b) => b.y + b.height)) - y,
  };
}

// Even clear pairwise gaps can leave prose between two panels under a wide
// caption. A merged rectangle may not cover more of a separator than any
// single member already did. Coordinates and areas are normalized to [0, 1].
export function mergeBounds<T extends { bounds: Box }>(
  members: T[],
  separators: T[],
) {
  const bounds = union(members.map((r) => r.bounds));
  if (members.length === 1) return bounds;
  for (const other of separators) {
    if (members.includes(other)) continue;
    const covered = intersection(bounds, other.bounds);
    if (
      covered > 0 &&
      members.every(
        (m) => intersection(m.bounds, other.bounds) + Number.EPSILON < covered,
      )
    )
      return;
  }
  return bounds;
}

// Signed distances are negative on overlap. On each axis the corridor
// covers the gap for disjoint intervals and their shared extent otherwise.
export function relation(a: Box, b: Box) {
  const x = Math.max(a.x, b.x),
    right = Math.min(a.x + a.width, b.x + b.width);
  const y = Math.max(a.y, b.y),
    bottom = Math.min(a.y + a.height, b.y + b.height);
  const dx = x - right,
    dy = y - bottom;
  const rowAdjacent = dy < 0 && dx <= 0.04;
  const gap = {
    x: Math.min(x, right),
    y: Math.min(y, bottom),
    width: Math.abs(dx),
    height: Math.abs(dy),
  };
  return {
    dx,
    dy,
    below: b.y - (a.y + a.height),
    distance: Math.hypot(Math.max(0, dx), Math.max(0, dy)),
    rowAdjacent,
    adjacent: (dx < 0 && dy <= 0.04) || rowAdjacent,
    blockedBy: (box: Box) => (dx > 0 || dy > 0) && intersection(gap, box) > 0,
  };
}

// Side captions share a row, allowing a small overlap at the detected edges.
// A diagonal gap is never a side link, however short its Euclidean distance.
export function figureRelation(panel: Box, caption: Box) {
  const link = relation(panel, caption);
  const side: "left" | "right" | undefined =
    link.dy < 0 && link.dx >= -0.01
      ? panel.x < caption.x
        ? "left"
        : "right"
      : undefined;
  return { ...link, side };
}
