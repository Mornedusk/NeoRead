import type { ReaderTheme, SelectionAnchor } from "@neoread/core";
import type { NoteAnchor } from "./readers/note-anchors";
/**
 * Card top-left from the end of its annotation on the PDF page, and an
 * optional resized box shared by every view of the annotation.
 */
export type AnnotationCardLayout = NonNullable<
  ReaderTheme["annotationCardLayouts"]
>[string];
export type CardBox = { w: number; h: number };

export const anchorKey = (anchor?: SelectionAnchor) =>
  anchor ? `${anchor.x}:${anchor.top}:${anchor.bottom}` : "";

export const anchorRect = (anchor: SelectionAnchor) => ({
  getBoundingClientRect: () =>
    new DOMRect(
      anchor.x,
      anchor.top,
      1,
      Math.max(1, anchor.bottom - anchor.top),
    ),
});

// A dropped hover card is kept on screen by shifting, never by flipping sides.
const shiftOnly = {
  side: "shift",
  align: "shift",
  fallbackAxisSide: "none",
} as const;
// Cards pinned to the PDF page stay at their page position, like page content.
const atMarker = {
  side: "none",
  align: "none",
  fallbackAxisSide: "none",
} as const;
// Cards in reflowed text stay above their line; sideways they shift to keep
// inside the pane.
const inPane = {
  side: "none",
  align: "shift",
  fallbackAxisSide: "none",
} as const;

export const CARD_GAP = 5;
type Point = { x: number; y: number };
export type Placement = Readonly<
  | { kind: "hover"; beside: SelectionAnchor; scale: 1 }
  | ({ kind: "pdf" | "reflow"; anchor: NoteAnchor; scale: number } & ReturnType<
      typeof stored
    >)
>;
function stored(layout?: AnnotationCardLayout) {
  const { x, y, w, h } = (
    layout && typeof layout === "object" ? layout : {}
  ) as Partial<Record<keyof AnnotationCardLayout, unknown>>;
  const finite = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value);
  return {
    at: finite(x) && finite(y) ? { x, y } : undefined,
    box: finite(w) && finite(h) && w > 0 && h > 0 ? { w, h } : undefined,
  };
}

export function pinnedPlacement(
  anchor: NoteAnchor,
  layout?: AnnotationCardLayout,
): Placement {
  return {
    kind: anchor.topRight ? "reflow" : "pdf",
    anchor,
    scale: anchor.scale,
    ...stored(layout),
  };
}

// The PDF marker's right edge is the origin in zoom-independent card units.
// Reflow shares the box but never changes the PDF position.
export function savedLayout(
  place: Placement,
  left: number,
  top: number,
  size?: CardBox,
): AnnotationCardLayout | undefined {
  if (place.kind === "hover") return;
  const kept = size
    ? { w: Math.round(size.w), h: Math.round(size.h) }
    : place.box;
  if (place.kind === "reflow")
    return size ? { ...place.at, ...kept } : undefined;
  const rect = place.anchor.element.getBoundingClientRect();
  const unit = (px: number) => Math.round((px / place.scale) * 10) / 10;
  return { x: unit(left - rect.right), y: unit(top - rect.top), ...kept };
}

export function position(
  place: Placement,
  delta: Point,
  dropped?: { left: number; top: number },
) {
  const { scale } = place;
  if (place.kind === "pdf" && place.at)
    return {
      anchor: place.anchor.element,
      side: "right",
      align: "start",
      sideOffset: place.at.x * scale + delta.x,
      alignOffset: place.at.y * scale + delta.y,
      collisionAvoidance: atMarker,
    } as const;
  if (!dropped && place.kind !== "hover") {
    const { topRight, start, element } = place.anchor;
    const base = topRight ?? start ?? element;
    return {
      anchor: {
        contextElement: base.contextElement,
        getBoundingClientRect: () => {
          const rect = base.getBoundingClientRect();
          return new DOMRect(
            rect.x + delta.x,
            rect.y + delta.y,
            rect.width,
            rect.height,
          );
        },
      },
      side: "top",
      align: topRight ? "end" : "start",
      sideOffset: CARD_GAP * scale,
      collisionAvoidance: inPane,
    } as const;
  }
  const base =
    place.kind === "hover" && !dropped
      ? place.beside
      : { x: dropped!.left, top: dropped!.top, bottom: dropped!.top };
  return {
    anchor: anchorRect({
      x: base.x + delta.x,
      top: base.top + delta.y,
      bottom: base.bottom + delta.y,
    }),
    side: dropped ? "right" : "top",
    align: "start",
    sideOffset: dropped ? 0 : CARD_GAP * scale,
    collisionAvoidance: dropped ? shiftOnly : undefined,
  } as const;
}
