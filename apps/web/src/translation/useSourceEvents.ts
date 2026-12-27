import { useMemo } from "react";
import {
  isPDFPageDecoration,
  type PDFBlock,
  type ReaderEvents,
} from "@neoread/core";
import type { useReadingSession } from "./useReadingSession";
import type { useReadingSync } from "./useReadingSync";
import type { useReadingPosition } from "./useReadingPosition";
import type { useParagraphTools } from "./useParagraphTools";
import { useStableHandlers } from "./useStableHandlers";
import { restoredSource } from "./reflow";

import { copyText } from "../chat/clipboard";

export function useSourceEvents(
  session: ReturnType<typeof useReadingSession>,
  sync: ReturnType<typeof useReadingSync>,
  position: ReturnType<typeof useReadingPosition>,
  hover: ReturnType<typeof useParagraphTools>["hover"],
  sourceSelection: ReaderEvents["selection"],
  setPopup: (popup: { block: PDFBlock; rect: DOMRect }) => void,
) {
  const {
    syncEnabledRef,
    explicitFocus,
    root,
    control,
    side,
    reading,
    settled,
    pendingRestore,
    progressSeeded,
    state,
    selecting,
  } = session;
  const { events, mode, reflow } = state.current;
  const { driftPage, recordReading, publishReading } = position;
  const { focusBlock, followTranslation } = sync;
  const overrides = useStableHandlers({
    selection: sourceSelection,
    blockFocus: (block) => {
      if (state.current.theme.blockFocus !== false)
        void focusBlock(block, "source");
    },
    location: (location, percentage) => {
      if (
        state.current.mode === "translation" ||
        state.current.reflow ||
        side.current !== "source" ||
        (pendingRestore.current && !!reading.current)
      )
        return;
      if (
        location.type === "pdf" &&
        !state.current.blocks.some(
          (b) =>
            b.page === location.page &&
            !isPDFPageDecoration(b) &&
            (b.image || b.text.trim()),
        )
      ) {
        reading.current = undefined;
        progressSeeded.current = true;
        driftPage(location.page);
        events.location(location, percentage);
      }
    },
    readingAnchor: (anchor) => {
      if (state.current.reflow || state.current.mode === "translation") return;
      if (
        explicitFocus.current.moving ||
        (pendingRestore.current && !!reading.current) ||
        !control.current.canFollow("source") ||
        selecting.current
      )
        return;
      recordReading(anchor);
      publishReading(anchor);
      if (
        state.current.mode === "parallel" &&
        !state.current.reflow &&
        syncEnabledRef.current
      )
        settled.follow(() => {
          void followTranslation(anchor, undefined, {
            smooth: true,
          });
        });
    },
    blockHover: (block) => {
      if (mode === "parallel") hover("source", block?.id);
    },
    blockAction: (block, action) => {
      // The page shows extracted text; copying gives the source
      // with the repairs its translation made.
      if (action === "copy" && !block.image) {
        const translation = state.current.translations.find(
          (t) => t.blockId === block.id,
        );
        void copyText(restoredSource(block.text, translation));
        return;
      }
      if (action !== "translate") {
        events.blockAction?.(block, action);
        return;
      }
      if (reflow) return;
      const button = root.current?.querySelector<HTMLElement>(
        `[data-block-id="${block.id}"] [data-block-action="translate"]`,
      );
      setPopup({
        block,
        rect:
          button?.getBoundingClientRect() ??
          root.current!.getBoundingClientRect(),
      });
    },
  } satisfies ReaderEvents);
  return useMemo(() => ({ ...events, ...overrides }), [events, overrides]);
}
