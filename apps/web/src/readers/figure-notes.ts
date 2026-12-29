import { blockAsset } from "../block-content";
import type {
  Annotation,
  ImageAttachment,
  PDFBlock,
  ReaderAnnotationTarget,
  ReaderSelection,
} from "@neoread/core";
import { overlap } from "./pdf-reading";

// Figure notes store only their page and bounds so reparsing can change block IDs.

/** Marks the badge as a block control, so readers' block and mark handlers skip it. */
export const figureNoteAttribute = "data-figure-note";

export function figureSelection(block: PDFBlock): ReaderSelection {
  const caption = block.caption || block.text;
  return {
    // A figure without a caption has no quote; its image identifies it.
    text: caption?.trim() ?? "",
    location: { type: "pdf", page: block.page, rects: [block.bounds] },
  };
}

/** Intersection over union: the saved bounds still describe this block. */
const sameBox = (a: PDFBlock["bounds"], b: PDFBlock["bounds"]) => {
  const shared = overlap(a, b);
  return (
    shared / (a.width * a.height + b.width * b.height - shared || 1) >= 0.5
  );
};

/** The image block an annotation is attached to in the current layout. */
export function figureBlock<B extends PDFBlock>(
  annotation: Annotation,
  blocks: B[],
): B | undefined {
  const location = annotation.location;
  if (annotation.kind === "bookmark") return;
  const rect = location.rects?.length === 1 ? location.rects[0] : undefined;
  if (
    !rect ||
    location.unresolved ||
    location.translation ||
    location.sourceAnchors
  )
    return;
  return blocks.find(
    (block) =>
      blockAsset(block) &&
      block.page === location.page &&
      sameBox(block.bounds, rect),
  );
}

/** Image blocks per PDF page, so each annotation compares only its own page. */
function imageCandidates<B extends PDFBlock>(blocks: B[]) {
  const byPage = new Map<number, B[]>();
  for (const block of blocks) {
    if (!blockAsset(block)) continue;
    const page = byPage.get(block.page);
    if (page) page.push(block);
    else byPage.set(block.page, [block]);
  }
  return (annotation: Annotation) => byPage.get(annotation.location.page) ?? [];
}

/** Figure annotations by the ID of their block in the current layout. */
export function figureNotes(annotations: Annotation[], blocks: PDFBlock[]) {
  const notes = new Map<string, string[]>();
  const candidates = imageCandidates(blocks);
  for (const annotation of annotations) {
    const block = figureBlock(annotation, candidates(annotation));
    if (block)
      notes.set(block.id, [...(notes.get(block.id) ?? []), annotation.id]);
  }
  return notes;
}

export function figureImages(annotations: Annotation[], blocks: PDFBlock[]) {
  const images = new Map<string, ImageAttachment>();
  const candidates = imageCandidates(blocks);
  for (const annotation of annotations) {
    const block = figureBlock(annotation, candidates(annotation));
    if (block)
      images.set(annotation.id, {
        id: block.id,
        page: block.page,
        label: block.label,
        caption: block.caption,
      });
  }
  return images;
}

/** The annotations behind a figure badge, anchored at the badge. */
export function figureNoteTarget(marker: Element): ReaderAnnotationTarget {
  const rect = marker.getBoundingClientRect();
  return {
    ids: (marker.getAttribute(figureNoteAttribute) ?? "").split(" "),
    anchor: {
      x: rect.left + rect.width / 2,
      top: rect.top,
      bottom: rect.bottom,
    },
  };
}

export type FigureNoteEvents = {
  hover?: (target: ReaderAnnotationTarget | null) => void;
  select?: (target: ReaderAnnotationTarget) => void;
};

/** The badge in an image block's top-right corner. */
export function createFigureNoteMarker(
  ids: string[],
  events: () => FigureNoteEvents,
) {
  const marker = document.createElement("button");
  marker.type = "button";
  marker.className = "figure-note-marker";
  marker.setAttribute("data-block-action", "annotation");
  marker.setAttribute("aria-label", "查看批注");
  marker.title = "查看批注";
  setFigureNoteIds(marker, ids);
  marker.addEventListener("pointerenter", () =>
    events().hover?.(figureNoteTarget(marker)),
  );
  marker.addEventListener("pointerleave", () => events().hover?.(null));
  marker.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    events().hover?.(null);
    events().select?.(figureNoteTarget(marker));
  });
  return marker;
}

export function setFigureNoteIds(marker: Element, ids: string[]) {
  const value = ids.join(" ");
  if (marker.getAttribute(figureNoteAttribute) !== value)
    marker.setAttribute(figureNoteAttribute, value);
}
