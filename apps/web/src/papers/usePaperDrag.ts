import { setPaperDragImage } from "./paper-drag-image";

import { useEffect, useRef } from "react";

import { DOCUMENT_DRAG_TYPE } from "../LibrarySidebar";

export function usePaperDrag(title: string, dragIds: () => string[]) {
  const dragImage = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => dragImage.current?.(), []);
  return {
    onDragStart: (e: React.DragEvent) => {
      const ids = dragIds();
      e.dataTransfer.setData(DOCUMENT_DRAG_TYPE, JSON.stringify(ids));
      e.dataTransfer.effectAllowed = "copy";
      dragImage.current?.();
      dragImage.current = setPaperDragImage(e.dataTransfer, title, ids.length);
    },
    onDragEnd: () => {
      dragImage.current?.();
      dragImage.current = undefined;
    },
  };
}
