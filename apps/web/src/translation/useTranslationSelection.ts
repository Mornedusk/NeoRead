import { useEffect } from "react";

import type {
  Document as ReaderDocument,
  PDFBlock,
  ReaderEvents,
  ReaderSelection,
} from "@neoread/core";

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
  mode,
  doc,
  events,
  reflow,
  blocks,
  sourceOnly,
}: {
  readingSession: ReturnType<typeof useReadingSession>;
  translationContent: ReturnType<typeof useTranslationContent>;
  mode: "source" | "parallel" | "translation";
  doc: ReaderDocument;
  events: ReaderEvents;
  reflow: boolean;
  blocks: PDFBlock[];
  sourceOnly: boolean;
}) {
  const { pane, scrollFrame, selecting, side, settled, selection } =
    readingSession;
  const { translations } = translationContent;
  useEffect(() => {
    if (pane.current) return installTranslationSelectionHighlight(pane.current);
  }, [mode, doc.id]);
  useEffect(() => () => cancelAnimationFrame(scrollFrame.current), []);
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
                  ),
                },
                {
                  ...target,
                  text: selectedSideText(
                    pane.current,
                    range,
                    "[data-translation-block]",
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
  return { sourceSelection, translatedSelection };
}
