import {
  useLayoutEffect,
  useRef,
  type PointerEvent as ReactPointerEvent,
} from "react";

interface Gesture {
  handle: HTMLElement;
  threshold?: number;
  start?: () => void;
  move: (x: number, y: number) => void;
  finish?: (cancelled: boolean) => void;
}

// A press inside a preview must still reach its double-click target. Handles
// capture immediately, the interior only once the drag threshold is crossed.
export function useCardGesture(identity?: string) {
  const dispose = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => () => dispose.current?.(), [identity]);
  return (
    event: ReactPointerEvent,
    { handle, threshold = 0, start, move, finish }: Gesture,
  ) => {
    if (event.button !== 0) return;
    event.preventDefault();
    dispose.current?.();
    const { pointerId, buttons, clientX, clientY } = event;
    const controller = new AbortController();
    const options = { signal: controller.signal, capture: true };
    let moved = false;
    const release = () => {
      controller.abort();
      dispose.current = undefined;
      if (handle.hasPointerCapture?.(pointerId))
        handle.releasePointerCapture(pointerId);
    };
    dispose.current = release;
    const end = (event: PointerEvent | Event) => {
      if ("pointerId" in event && event.pointerId !== pointerId) return;
      release();
      if (moved)
        finish?.(event.type === "pointercancel" || event.type === "blur");
    };
    const update = (pointer: PointerEvent) => {
      if (pointer.pointerId !== pointerId) return;
      if (buttons & 1 && !(pointer.buttons & 1)) return end(pointer);
      const x = pointer.clientX - clientX,
        y = pointer.clientY - clientY;
      if (!moved) {
        if (Math.hypot(x, y) <= threshold) return;
        moved = true;
        if (threshold) handle.setPointerCapture?.(pointerId);
        start?.();
      }
      move(x, y);
    };
    if (!threshold) handle.setPointerCapture?.(pointerId);
    handle.addEventListener("lostpointercapture", end, options);
    window.addEventListener("pointermove", update, options);
    window.addEventListener("pointerup", end, options);
    window.addEventListener("pointercancel", end, options);
    window.addEventListener("blur", end, options);
  };
}
