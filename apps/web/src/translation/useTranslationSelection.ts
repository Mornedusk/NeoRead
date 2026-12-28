import { useCallback, useEffect, type RefObject } from "react";

import type { ReaderEvents, ReaderSelection } from "@neoread/core";

import { reflowSourceSelection } from "./reflow-selection";

import {
  selectedSideText,
  translatedSelection as captureTranslationSelection,
} from "./selection";
import { installTranslationSelectionHighlight } from "./selection-highlight";

import type { useReadingSession } from "./useReadingSession";
import type { useTranslationContent } from "./useTranslationContent";
export function useTranslationSelection({
  readingSession,
  translationContent,
  events,
  reflow,
  sourceOnly,
}: {
  readingSession: ReturnType<typeof useReadingSession>;
  translationContent: ReturnType<typeof useTranslationContent>;
  events: ReaderEvents;
  reflow: boolean;

  sourceOnly: boolean;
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
  const translatedSelection = () => {
    selecting.current = false;
    const selected = window.getSelection();
    if (!selected?.rangeCount || !selected.toString().trim() || !pane.current)
      return;
    const range = selected.getRangeAt(0);
    if (reflow) {
      const source = reflowSourceSelection(pane.current, range, blocks);
      const target = sourceOnly
        ? undefined
        : captureTranslationSelection(pane.current, range, blocks, translations)
            ?.selection;
      const value =
        source && target
          ? {
              ...source,
              parts: [
                {
                  ...source,
                  text: selectedSideText(
                    pane.current,
                    range,
                    "[data-reflow-source]",
                    blocks,
                    translations,
                  ),
                },
                {
                  ...target,
                  text: selectedSideText(
                    pane.current,
                    range,
                    "[data-translation-block]",
                    blocks,
                    translations,
                  ),
                },
              ],
            }
          : (source ?? target);
      if (value) {
        selection.current = value;
        events.selection(value);
      }
      return;
    }
    const value = captureTranslationSelection(
      pane.current,
      selected.getRangeAt(0),
      blocks,
      translations,
    );
    if (!value) return;
    selection.current = value.selection;
    events.selection(value.selection);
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
