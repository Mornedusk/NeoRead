import { useCallback, useEffect, type RefObject } from "react";

import type { ReaderEvents, ReaderSelection } from "@neoread/core";

import { useStableHandlers } from "./useStableHandlers";
import { logicalSelection } from "./logical-selection";
import type { BlockPolicy } from "./blocks/presentation";
import { reflowSourceSelection } from "./reflow-selection";

import { translatedSelection as captureTranslationSelection } from "./selection";
import { installTranslationSelectionHighlight } from "./selection-highlight";

import type { useReadingSession } from "./useReadingSession";
import type { useTranslationContent } from "./useTranslationContent";
export function useTranslationSelection({
  readingSession,
  translationContent,
  events,
  reflow,
  policy,
}: {
  readingSession: ReturnType<typeof useReadingSession>;
  translationContent: ReturnType<typeof useTranslationContent>;
  events: ReaderEvents;
  reflow: boolean;

  policy: BlockPolicy;
}) {
  const { pane, selecting, side, settled, selection } = readingSession;
  const { byId: translations, visibleBlocks: blocks } = translationContent;
  const bindPane = useTranslationPane(pane);
  useEffect(() => {
    const release = () => {
      selecting.current = false;
    };
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    return () => {
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
    };
  }, []);
  const sourceSelection = (value: ReaderSelection | null) => {
    if (side.current !== "source") return;
    if (value) settled.cancel();
    selection.current = value;
    events.selection(value);
  };
  const resolve = (host: HTMLElement, range: Range) =>
    logicalSelection(host, range, blocks, translations, policy);
  const { copy } = useStableHandlers({
    copy(event: ClipboardEvent) {
      const host = pane.current;
      const selected = window.getSelection();
      if (
        !host ||
        !event.clipboardData ||
        !selected?.rangeCount ||
        selected.isCollapsed
      )
        return;
      const range = selected.getRangeAt(0);
      if (!host.contains(range.commonAncestorContainer)) return;
      const logical = resolve(host, range);
      if (!logical.crossesRows || !logical.text) return;
      event.clipboardData.setData("text/plain", logical.text);
      event.preventDefault();
    },
  });
  useEffect(() => {
    document.addEventListener("copy", copy, true);
    return () => document.removeEventListener("copy", copy, true);
  }, [copy]);
  const translatedSelection = () => {
    selecting.current = false;
    const selected = window.getSelection();
    if (!selected?.rangeCount || !selected.toString().trim() || !pane.current)
      return;
    const range = selected.getRangeAt(0);
    const logical = resolve(pane.current, range);
    const source = reflow
      ? reflowSourceSelection(pane.current, range, blocks, logical)
      : undefined;
    const target = policy.translate
      ? captureTranslationSelection(
          pane.current,
          range,
          blocks,
          translations,
          logical,
        )?.selection
      : undefined;
    const value =
      source && target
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
    if (!value) return;
    selection.current = value;
    events.selection(value);
  };
  return { sourceSelection, translatedSelection, bindPane };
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
