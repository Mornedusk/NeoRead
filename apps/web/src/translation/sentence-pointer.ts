import { isReaderScrolling } from "../readers/reader-scroll";
import { formulaAwareRects } from "./formula-highlight";
import {
  annotationsAtPoint,
  annotationsInRects,
  inside,
} from "./annotation-hover";
import { PDFSentenceHover } from "./pdf-sentence-hover";
import type {
  Annotation,
  ReaderAnnotationTarget,
  TranslationBlock,
} from "@neoread/core";
import { segmentSentences } from "./reflow";
import { figureNoteAttribute } from "../readers/figure-notes";
import type { SentenceIndex, MarkData } from "./sentence-index";
// Controls, block actions and annotation cards (rendered inside the reader
// over PDF text) are not marked text.
const skipTargets =
  "a,button,input,textarea,[data-block-action],[data-annotation-preview]";

export function installSentencePointer(
  host: HTMLElement,
  indexes: SentenceIndex,
  latest: { current: MarkData },
  linked: boolean,
) {
  let pointer: { target: Element; x: number; y: number } | undefined;
  const { sourceRanges, targetRanges } = indexes;
  const hover = new PDFSentenceHover(host);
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
  let leaveTimer: ReturnType<typeof setTimeout> | undefined;
  let anchor: { x: number; y: number } | undefined;
  let activeRanges: Range[] = [];
  let activeAnnotationTarget: ReaderAnnotationTarget | null = null;
  // Marks in the active sentence and its hover, so moving within the
  // sentence can open and close the note card over the marked text.
  let activeMarked: Annotation[] = [];
  let activeHover: { key: string; ranges: Range[] } | undefined;
  const cancelEnter = () => {
    clearTimeout(enterTimer);
    enterTimer = undefined;
    anchor = undefined;
  };
  const cancelLeave = () => {
    clearTimeout(leaveTimer);
    leaveTimer = undefined;
  };
  const deferClear = () => {
    if (leaveTimer !== undefined || !activeRanges.length) return;
    leaveTimer = setTimeout(() => {
      leaveTimer = undefined;
      activeRanges = [];
      activeAnnotationTarget = null;
      activeMarked = [];
      activeHover = undefined;
      hover.clear();
    }, 500);
  };
  const clearHover = () => {
    latest.current.events.annotationHover?.(null);
    pointer = undefined;
    cancelEnter();
    deferClear();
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
    if (
      !pointer &&
      !activeHover &&
      !activeAnnotationTarget &&
      enterTimer === undefined &&
      leaveTimer === undefined
    )
      return;
    latest.current.events.annotationHover?.(null);
    pointer = undefined;
    cancelEnter();
    cancelLeave();
    activeRanges = [];
    activeAnnotationTarget = null;
    activeMarked = [];
    activeHover = undefined;
    hover.clear(true);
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
    const { blocks, translations, marks } = indexes;
    const target =
      document.elementFromPoint?.(point.x, point.y) ?? point.target;
    const event = { clientX: point.x, clientY: point.y };
    if (
      !host.contains(target) ||
      target.closest(skipTargets) ||
      window.getSelection()?.toString().trim()
    ) {
      deferClear();
      return;
    }
    const direct = annotationsAtPoint(
      host,
      latest.current.annotations,
      marks,
      point.x,
      point.y,
      rectsOf,
    );
    const translated = target.closest<HTMLElement>("[data-sentence]");
    const reflowed = target.closest<HTMLElement>("[data-source-sentence]");
    let t: TranslationBlock | undefined,
      index = -1,
      fromTranslation = false;
    if (reflowed) {
      const blockId = reflowed.closest<HTMLElement>("[data-reflow-source]")
        ?.dataset.reflowSource;
      const block = blocks.get(blockId ?? "");
      t = translations.get(blockId ?? "");
      if (!t && block?.text)
        t = {
          blockId: block.id,
          sourceHash: "",
          status: "complete",
          sentences: segmentSentences(
            block.image
              ? (block as { caption?: string }).caption || block.text
              : block.text,
          ),
        };
      index = Number(reflowed.dataset.sourceSentence);
      if (
        t &&
        !sourceRanges(t, index).some((r) =>
          containsPoint(r, event.clientX, event.clientY),
        )
      ) {
        deferClear();
        return;
      }
    } else if (translated) {
      const blockId = translated.closest<HTMLElement>(
        "[data-translation-block]",
      )?.dataset.translationBlock;
      t = translations.get(blockId ?? "");
      index = Number(translated.dataset.sentence);
      fromTranslation = true;
      // The full-width sentence container includes whitespace outside the text.
      if (
        !targetRanges(blockId ?? "", index).some((r) =>
          containsPoint(r, event.clientX, event.clientY),
        )
      ) {
        deferClear();
        return;
      }
    } else {
      const page = target.closest<HTMLElement>(".page[data-page-number]");
      const rect = page?.getBoundingClientRect();
      const x = rect ? (event.clientX - rect.left) / rect.width : 0,
        y = rect ? (event.clientY - rect.top) / rect.height : 0;
      const block = indexes.pages
        .get(Number(page?.dataset.pageNumber))
        ?.find(
          (b) =>
            x >= b.bounds.x &&
            x <= b.bounds.x + b.bounds.width &&
            y >= b.bounds.y &&
            y <= b.bounds.y + b.bounds.height,
        );
      t = translations.get(block?.id ?? "");
      if (!t && block?.text && !block.image) {
        t = {
          blockId: block.id,
          sourceHash: "",
          status: "complete",
          sentences: segmentSentences(block.text),
        };
      }
      if (t)
        index = t.sentences.findIndex((_, i) =>
          sourceRanges(t!, i).some((r) =>
            containsPoint(r, event.clientX, event.clientY),
          ),
        );
    }
    if (!t || index < 0 || !t.sentences[index]) {
      report(direct.annotations, direct.rects, point.x);
      deferClear();
      return;
    }
    const ranges = [
      ...(!fromTranslation || linked ? sourceRanges(t, index) : []),
      ...(fromTranslation || linked ? targetRanges(t.blockId, index) : []),
    ];
    cancelLeave();
    activeRanges = fromTranslation
      ? targetRanges(t.blockId, index)
      : sourceRanges(t, index);
    const rects = activeRanges.flatMap(rectsOf);
    activeMarked = [
      ...new Set([
        ...annotationsInRects(host, latest.current.annotations, marks, rects),
        ...direct.annotations,
      ]),
    ];
    activeHover = { key: `${t.blockId}:${index}:${fromTranslation}`, ranges };
    applyPoint(point.x, point.y);
  };
  // Only the marked text opens the note. The sentence hover stays on, painted
  // beneath the marks.
  const applyPoint = (x: number, y: number) => {
    const hit = activeMarked.length
      ? annotationsAtPoint(host, activeMarked, indexes.marks, x, y, rectsOf)
      : { annotations: [], rects: [] };
    report(hit.annotations, hit.rects, x);
    if (activeHover) hover.show(activeHover.key, activeHover.ranges);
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
    // Reuse cached rectangles while inside the active sentence. No text
    // matching or layout reads are needed for normal pointer movement.
    if (
      activeRanges.some((range) =>
        containsPoint(range, event.clientX, event.clientY),
      )
    ) {
      cancelEnter();
      cancelLeave();
      applyPoint(event.clientX, event.clientY);
      return;
    }
    latest.current.events.annotationHover?.(null);
    deferClear();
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
      hover.invalidate();
      if (pointer && activeRanges.length && leaveTimer === undefined)
        resolveHover(pointer);
    },
    destroy() {
      cancelEnter();
      cancelLeave();
      host.removeEventListener("pointercancel", interruptHover);
      host.removeEventListener("pointermove", move);
      host.removeEventListener("pointerleave", clearHover);
      host.removeEventListener("pointerdown", down, true);
      host.removeEventListener("click", click, true);
      window.removeEventListener("scroll", interruptHover, true);
      latest.current.events.annotationHover?.(null);
      hover.destroy();
    },
  };
}
