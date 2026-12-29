import { isReaderScrolling } from "../readers/reader-scroll";
import { formulaAwareRects } from "./formula-highlight";
import { annotationsAtPoint, inside } from "./annotation-hover";
import type { Annotation, ReaderAnnotationTarget } from "@neoread/core";
import { figureNoteAttribute } from "../readers/figure-notes";
import type { ReadingMarkIndex, MarkData } from "./reading-mark-index";
// Controls, block actions and annotation cards (rendered inside the reader
// over PDF text) are not marked text.
const skipTargets =
  "a,button,input,textarea,[data-block-action],[data-annotation-preview]";

export function installAnnotationPointer(
  host: HTMLElement,
  indexes: ReadingMarkIndex,
  latest: { current: MarkData },
) {
  let pointer: { target: Element; x: number; y: number } | undefined;
  let geometry = new WeakMap<Range, DOMRect[]>();
  const rectsOf = (range: Range) => {
    let rects = geometry.get(range);
    if (!rects) {
      rects = formulaAwareRects([range]);
      geometry.set(range, rects);
    }
    return rects;
  };
  const containsPoint = (range: Range, x: number, y: number) =>
    rectsOf(range).some((r) => inside(r, x, y));
  let enterTimer: ReturnType<typeof setTimeout> | undefined;
  let anchor: { x: number; y: number } | undefined;
  let activeAnnotationTarget: ReaderAnnotationTarget | null = null;
  const cancelEnter = () => {
    clearTimeout(enterTimer);
    enterTimer = undefined;
    anchor = undefined;
  };
  const clearHover = () => {
    if (pointer || activeAnnotationTarget)
      latest.current.events.annotationHover?.(null);
    pointer = undefined;
    activeAnnotationTarget = null;
    cancelEnter();
  };
  let pressed: { x: number; y: number } | undefined;
  const interruptHover = (event?: Event) => {
    if (
      event?.target instanceof Element &&
      !host.contains(event.target) &&
      !event.target.contains(host)
    )
      return;
    geometry = new WeakMap();
    pressed = undefined;
    clearHover();
  };
  const report = (matches: Annotation[], rects: DOMRect[], x: number) => {
    activeAnnotationTarget =
      matches.length && rects.length
        ? {
            ids: matches.map((a) => a.id),
            anchor: {
              x,
              top: Math.min(...rects.map((r) => r.top)),
              bottom: Math.max(...rects.map((r) => r.bottom)),
            },
          }
        : null;
    latest.current.events.annotationHover?.(activeAnnotationTarget);
  };
  const resolveHover = (point: { target: Element; x: number; y: number }) => {
    const { marks } = indexes;
    const target =
      document.elementFromPoint?.(point.x, point.y) ?? point.target;
    if (
      !host.contains(target) ||
      target.closest(skipTargets) ||
      window.getSelection()?.toString().trim()
    ) {
      clearHover();
      return;
    }
    const direct = annotationsAtPoint(
      host,
      indexes.visible,
      marks,
      point.x,
      point.y,
      rectsOf,
    );
    report(direct.annotations, direct.rects, point.x);
  };
  const move = (event: PointerEvent) => {
    const pane =
      event.target instanceof Element &&
      event.target.closest(".pdf-container,.translation-document");
    if (pane && isReaderScrolling(pane)) return;
    if (event.buttons || window.getSelection()?.toString().trim()) {
      interruptHover();
      return;
    }
    if (!(event.target instanceof Element)) {
      clearHover();
      return;
    }
    // The badge reports its own annotation hover; a pending dwell from the
    // text around it must not resolve to "no annotation" and close its card.
    if (event.target.closest(`[${figureNoteAttribute}]`)) {
      cancelEnter();
      pointer = undefined;
      return;
    }
    pointer = {
      target: event.target,
      x: event.clientX,
      y: event.clientY,
    };
    // Tolerate hand jitter without postponing the dwell indefinitely.
    if (
      anchor &&
      Math.hypot(anchor.x - event.clientX, anchor.y - event.clientY) <= 4
    )
      return;
    cancelEnter();
    anchor = { x: event.clientX, y: event.clientY };
    enterTimer = setTimeout(() => {
      enterTimer = undefined;
      anchor = undefined;
      if (pointer) resolveHover(pointer);
    }, 100);
  };
  const down = (event: PointerEvent) => {
    interruptHover();
    pressed =
      event.button === 0 ? { x: event.clientX, y: event.clientY } : undefined;
  };
  const click = (event: MouseEvent) => {
    const start = pressed;
    pressed = undefined;
    if (
      event.defaultPrevented ||
      !start ||
      Math.hypot(start.x - event.clientX, start.y - event.clientY) > 5 ||
      window.getSelection()?.toString().trim()
    )
      return;
    const target = event.target instanceof Element ? event.target : undefined;
    if (target?.closest(skipTargets)) return;
    const matches = indexes.marks.filter((m) =>
      containsPoint(m.range, event.clientX, event.clientY),
    );
    if (!matches.length) return;
    event.preventDefault();
    event.stopPropagation();
    const rect = matches[0].range.getBoundingClientRect();
    latest.current.events.annotation?.({
      ids: [...new Set(matches.map((m) => m.annotation.id))],
      anchor: { x: event.clientX, top: rect.top, bottom: rect.bottom },
    });
  };
  host.addEventListener("pointercancel", interruptHover);
  host.addEventListener("pointermove", move);
  host.addEventListener("pointerleave", clearHover);
  host.addEventListener("pointerdown", down, true);
  host.addEventListener("click", click, true);
  // Invalidate pointer geometry and pending dwell on any reader scroll.
  window.addEventListener("scroll", interruptHover, {
    capture: true,
    passive: true,
  });

  return {
    refresh() {
      geometry = new WeakMap();
      if (pointer && enterTimer === undefined) resolveHover(pointer);
    },
    destroy() {
      cancelEnter();
      host.removeEventListener("pointercancel", interruptHover);
      host.removeEventListener("pointermove", move);
      host.removeEventListener("pointerleave", clearHover);
      host.removeEventListener("pointerdown", down, true);
      host.removeEventListener("click", click, true);
      window.removeEventListener("scroll", interruptHover, true);
      latest.current.events.annotationHover?.(null);
    },
  };
}
