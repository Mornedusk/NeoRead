import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";

import type { ReaderEvents, ReaderSelection } from "@neoread/core";
import { isSelectionToolbar } from "../readers/selection-anchor";

import { useStableHandlers } from "./useStableHandlers";
import { logicalSelection } from "./logical-selection";
import type { BlockPolicy } from "./blocks/presentation";
import { reflowSourceSelection } from "./reflow-selection";

import { translatedSelection as captureTranslationSelection } from "./selection";
import { installTranslationSelectionHighlight } from "./selection-highlight";

import type { useReadingSession } from "./useReadingSession";
import type { useTranslationContent } from "./useTranslationContent";

function paneRange(host: HTMLElement | null, selected = window.getSelection()) {
  if (!host?.isConnected || !selected?.rangeCount) return;
  const range = selected.getRangeAt(0);
  if (host.contains(range.commonAncestorContainer)) return range;
}

function selectedTextRange(host: HTMLElement | null) {
  const selected = window.getSelection();
  const range = paneRange(host, selected);
  if (range && selected && !selected.isCollapsed && selected.toString().trim())
    return range;
}

function rowControl(target: EventTarget | null) {
  return (
    target instanceof Element &&
    target.closest(".block-actions, button.translation-image")
  );
}

export function useTranslationSelection({
  readingSession,
  translationContent,
  active,
  events,
  policy,
}: {
  readingSession: ReturnType<typeof useReadingSession>;
  translationContent: ReturnType<typeof useTranslationContent>;
  active: boolean;
  events: ReaderEvents;
  policy: BlockPolicy;
}) {
  const { pane, selecting, side, settled, selection, state, pressedBlock } =
    readingSession;
  const { mode, reflow } = state.current;
  const { byId: translations, visibleBlocks: blocks } = translationContent;
  const bindPane = useTranslationPane(pane);
  // Saved marks have a viewport anchor but no native selection to observe.
  const annotationTop = useRef<number | undefined>(undefined);
  const paneEvents: ReaderEvents = {
    ...events,
    annotation(target) {
      annotationTop.current =
        target && side.current === "translation"
          ? pane.current?.scrollTop
          : undefined;
      events.annotation?.(target);
    },
  };
  const { clearActiveSelection, clearAnnotation } = useStableHandlers({
    clearActiveSelection(clearDOM = false) {
      if (clearDOM) {
        const selected = window.getSelection();
        if (paneRange(pane.current, selected)) selected?.removeAllRanges();
      }
      if (!selection.current) return;
      selection.current = null;
      events.selection(null);
    },
    clearAnnotation() {
      if (annotationTop.current !== undefined) paneEvents.annotation?.(null);
    },
  });
  const beginSelection = (event: PointerEvent) => {
    if (event.button === 2 || rowControl(event.target)) return false;
    const section =
      event.target instanceof Element &&
      event.target.closest<HTMLElement>("section[data-reader-row]");
    // Scrollbar presses must keep following the thumb while the pointer is down.
    pressedBlock.current =
      section && event.button === 0
        ? { id: section.dataset.readerRow!, x: event.clientX, y: event.clientY }
        : undefined;
    selecting.current = !!pressedBlock.current;
    // Leave native text presses to the browser for shift-click and dragging.
    clearActiveSelection(!section);
    return true;
  };
  const sourceSelection = (value: ReaderSelection | null) => {
    if (!value) {
      if (selection.current?.owner === "source") clearActiveSelection();
      return;
    }
    if (!active || side.current !== "source") return;
    settled.cancel();
    selection.current = { owner: "source", value };
    events.selection(value);
  };
  // Compare with the viewport at capture, even when a drag ended during
  // the same scroll burst or a queued scroll event has no displacement.
  const selectionScroll = (host: HTMLElement) => {
    if (selecting.current) return;
    const current = selection.current;
    if (
      current?.owner === "translation" &&
      current.scrollTop !== host.scrollTop
    )
      clearActiveSelection(true);
    if (
      annotationTop.current !== undefined &&
      annotationTop.current !== host.scrollTop
    )
      clearAnnotation();
  };
  const resolve = (host: HTMLElement, range: Range) =>
    logicalSelection(host, range, blocks, translations, policy);
  const { copy } = useStableHandlers({
    copy(event: ClipboardEvent) {
      const host = pane.current;
      const range = paneRange(host);
      if (!host || !event.clipboardData || !range || range.collapsed) return;
      const logical = resolve(host, range);
      if (!logical.crossesRows || !logical.text) return;
      event.clipboardData.setData("text/plain", logical.text);
      event.preventDefault();
    },
  });
  useLayoutEffect(() => {
    if (!active) return;
    if (!pane.current) return () => clearActiveSelection();
    const listeners = new AbortController();
    const { signal } = listeners;
    const release = () => {
      selecting.current = false;
    };
    const change = () => {
      if (
        selection.current?.owner === "translation" &&
        !selecting.current &&
        !selectedTextRange(pane.current)
      )
        clearActiveSelection();
    };
    const press = (event: PointerEvent) => {
      if (
        selection.current?.owner !== "translation" &&
        annotationTop.current === undefined
      )
        return;
      if (isSelectionToolbar(event.target)) return;
      const inside =
        event.target instanceof Node && pane.current?.contains(event.target);
      if (inside && event.button === 2) return;
      clearAnnotation();
      if (
        selection.current?.owner === "translation" &&
        (!inside || rowControl(event.target))
      )
        clearActiveSelection(true);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      clearAnnotation();
      if (selection.current?.owner === "translation")
        clearActiveSelection(true);
    };
    window.addEventListener("pointerdown", press, { capture: true, signal });
    window.addEventListener("pointerup", release, { signal });
    window.addEventListener("pointercancel", release, { signal });
    window.addEventListener("keydown", key, { capture: true, signal });
    document.addEventListener("selectionchange", change, { signal });
    document.addEventListener("copy", copy, { capture: true, signal });
    return () => {
      listeners.abort();
      release();
      pressedBlock.current = undefined;
      clearActiveSelection(true);
      clearAnnotation();
    };
  }, [active, mode, reflow, copy, clearActiveSelection, clearAnnotation]);
  const capture = (host: HTMLElement, range: Range) => {
    const logical = resolve(host, range);
    const source = logical.source.length
      ? reflowSourceSelection(host, range, blocks, logical)
      : undefined;
    const target = policy.translate
      ? captureTranslationSelection(host, range, blocks, translations, logical)
          ?.selection
      : undefined;
    return source && target
      ? {
          ...source,
          text: logical.text,
          parts: [
            {
              ...source,
              text: logical.source.map((p) => p.text).join("\n\n"),
            },
            {
              ...target,
              text: logical.target.map((p) => p.text).join("\n\n"),
            },
          ],
        }
      : (source ?? target);
  };
  const translatedSelection = () => {
    selecting.current = false;
    const host = pane.current;
    if (!active || !host) return;
    const range = selectedTextRange(host);
    const value = range && capture(host, range);
    if (!value) {
      if (selection.current?.owner === "translation") clearActiveSelection();
      return;
    }
    selection.current = {
      owner: "translation",
      value,
      scrollTop: host.scrollTop,
    };
    events.selection(value);
  };
  return {
    sourceSelection,
    translatedSelection,
    bindPane,
    clearActiveSelection,
    selectionScroll,
    beginSelection,
    paneEvents,
  };
}

export function useTranslationPane(pane: RefObject<HTMLDivElement | null>) {
  return useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) return;
      pane.current = node;
      const remove = installTranslationSelectionHighlight(node);
      return () => {
        remove?.();
        pane.current = null;
      };
    },
    [pane],
  );
}
