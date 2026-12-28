/** Drag payload for documents moved onto sidebar targets. */
export const DOCUMENT_DRAG_TYPE = "application/x-neoread-papers";

export const categoryDragType = "application/x-neoread-category";

export function droppedIds(data: DataTransfer) {
  try {
    const ids: unknown = JSON.parse(data.getData(DOCUMENT_DRAG_TYPE));
    return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export function writeDocumentDrag(data: DataTransfer, ids: string[]) {
  data.setData(DOCUMENT_DRAG_TYPE, JSON.stringify(ids));
  data.effectAllowed = "copy";
}
