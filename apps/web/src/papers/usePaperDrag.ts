import { setPaperDragImage } from "./paper-drag-image";

import { useEffect, useRef } from "react";

import { writeDocumentDrag } from "./drag";

export function usePaperDrag(title: string, dragIds: () => string[]) {
  const dragImage = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => dragImage.current?.(), []);
  return {
    onDragStart: (e: React.DragEvent) => {
      const ids = dragIds();
      writeDocumentDrag(e.dataTransfer, ids);
      dragImage.current?.();
      dragImage.current = setPaperDragImage(e.dataTransfer, title, ids.length);
    },
    onDragEnd: () => {
      dragImage.current?.();
      dragImage.current = undefined;
    },
  };
}
