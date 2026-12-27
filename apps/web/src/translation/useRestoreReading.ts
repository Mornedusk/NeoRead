import { useLayoutEffect } from "react";

import type {
  Document as ReaderDocument,
  PDFBlock,
  ReaderAdapter,
  ReaderEvents,
} from "@neoread/core";

import { toast } from "sonner";

import type { ReadingMode } from "./reading-mode";

import type { Dispatch, SetStateAction } from "react";
import type { useReadingSession } from "./useReadingSession";
import type { useReadingSync } from "./useReadingSync";
import type { useParagraphTools } from "./useParagraphTools";
import type { useReadingPosition } from "./useReadingPosition";
import type { useTranslationContent } from "./useTranslationContent";
export function useRestoreReading({
  readingSession,
  readingSync,
  paragraphTools,
  readingPosition,
  translationContent,
  doc,
  blocks,
  paneMode,
  active,
  engine,
  setPopup,
  readingMode,
  events,
  reflow,
  mode,
}: {
  readingSession: ReturnType<typeof useReadingSession>;
  readingSync: ReturnType<typeof useReadingSync>;
  paragraphTools: ReturnType<typeof useParagraphTools>;
  readingPosition: ReturnType<typeof useReadingPosition>;
  translationContent: ReturnType<typeof useTranslationContent>;
  doc: ReaderDocument;
  blocks: PDFBlock[];
  paneMode: "source" | "parallel" | "translation";
  active: boolean;
  engine: ReaderAdapter | undefined;
  setPopup: Dispatch<
    SetStateAction<{ block: PDFBlock; rect: DOMRect } | undefined>
  >;
  readingMode: ReadingMode;
  events: ReaderEvents;
  reflow: boolean;
  mode: "source" | "parallel" | "translation";
}) {
  const {
    progressSeeded,
    reading,
    sourceReturnOperation,
    sourceView,
    scrollFrame,
    pendingRestore,
    reflowRestored,
    cancelTranslationMotion,
    deferredFocus,
    explicitFocus,
    previousPaneMode,
    selection,
    state,
    pane,
    targetNode,
  } = readingSession;
  const { locationBlock, input, followTranslation } = readingSync;
  const { hoverOwner, paragraphHover } = paragraphTools;
  const { pinPage, publishReading, recordReading } = readingPosition;
  const { visibleBlocks } = translationContent;
  useLayoutEffect(() => {
    if (progressSeeded.current || reading.current) return;
    if (doc.progress?.type !== "pdf") {
      progressSeeded.current = true;
      return;
    }
    const block = locationBlock(doc.progress);
    if (!block) return;
    reading.current = { blockId: block.id, fraction: 0.5 };
    progressSeeded.current = true;
  }, [blocks, doc.id]);
  useLayoutEffect(() => {
    input(paneMode === "translation" ? "translation" : "source", true);
    if (!active && sourceReturnOperation.current !== undefined) {
      engine?.discardSourceZoom?.();
      sourceView.current = undefined;
      sourceReturnOperation.current = undefined;
    }
    cancelAnimationFrame(scrollFrame.current);
    scrollFrame.current = 0;
    pendingRestore.current = true;
    reflowRestored.current = false;
    if (reading.current)
      reading.current = { ...reading.current, fraction: 0.5 };
    engine?.cancelBlockFocus?.();
    setPopup(undefined);
    return () => {
      cancelAnimationFrame(scrollFrame.current);
      scrollFrame.current = 0;
      cancelTranslationMotion();
      deferredFocus.cancel();
      explicitFocus.current.operation++;
      engine?.cancelBlockFocus?.();
    };
  }, [readingMode, paneMode, active, doc.id]);
  useLayoutEffect(() => {
    if (!engine || !active) return;
    hoverOwner.current = undefined;
    paragraphHover.current?.clear();
    engine.hoverBlock?.(null);
    const layoutChanged = previousPaneMode.current !== paneMode;
    previousPaneMode.current = paneMode;
    let cancelled = false;
    selection.current = null;
    events.selection(null);
    window.getSelection()?.removeAllRanges();
    void engine.focusSentences?.("", []);
    const anchor = reading.current;
    const operation = explicitFocus.current.operation;
    // Late parsed blocks can restart this effect before the two layout frames
    // finish. Keep the original operation until the return actually runs.
    if (paneMode !== "source") sourceReturnOperation.current = undefined;
    else if (layoutChanged && sourceView.current)
      sourceReturnOperation.current = operation;
    const sourceOperation = sourceReturnOperation.current;
    const restoringSource = sourceOperation !== undefined;
    const restore = async () => {
      if (!pendingRestore.current) return;
      if (reflow) {
        restoreReflow();
        return;
      }
      let restored: boolean | undefined;
      if (layoutChanged || restoringSource) {
        if (restoringSource && sourceView.current) {
          const saved = sourceView.current;
          sourceView.current = undefined;
          restored = engine.restoreSourceZoom?.(
            !saved.changedFrom
              ? "saved"
              : saved.changedFrom === "translation" && anchor
                ? "paragraph"
                : "current",
          );
          if (restored) {
            // The viewport already owns the position. Do not replace it with
            // an anchor produced by automatic following in the other mode.
            const current = saved.changedFrom ? anchor : saved.anchor;
            reading.current = current;
            pendingRestore.current = false;
            const block = blocks.find((block) => block.id === current?.blockId);
            if (block && current) {
              pinPage(block.page);
              publishReading(current);
            }
            return;
          }
        }
        if (restored === undefined) {
          // Keep the usual fit-width path when there was no source snapshot.
          events.zoom?.("width");
          await engine.setTheme({ ...state.current.theme, zoom: "width" });
          if (cancelled || operation !== explicitFocus.current.operation)
            return;
        }
      }
      if (anchor && !blocks.some((block) => block.id === anchor.blockId))
        return;
      if (!anchor && doc.progress?.type === "pdf" && !progressSeeded.current)
        return;
      if (mode !== "translation" && anchor) {
        await engine.followBlock?.(anchor);
      }
      if (
        !cancelled &&
        operation === explicitFocus.current.operation &&
        mode !== "source" &&
        anchor
      )
        followTranslation(anchor);
      if (
        !cancelled &&
        operation === explicitFocus.current.operation &&
        anchor
      ) {
        pendingRestore.current = false;
        const block = blocks.find((block) => block.id === anchor.blockId);
        if (block) pinPage(block.page);
        publishReading(anchor);
      } else if (
        !anchor &&
        !cancelled &&
        operation === explicitFocus.current.operation
      ) {
        pendingRestore.current = false;
      }
    };
    const apply = () =>
      void restore().catch((e) => {
        if (!cancelled) toast.error(e.message);
      });
    let frame = 0;
    if (layoutChanged || restoringSource) {
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          if (cancelled) return;
          if (restoringSource) sourceReturnOperation.current = undefined;
          if (
            (sourceOperation ?? operation) === explicitFocus.current.operation
          )
            apply();
          else if (restoringSource && sourceView.current) {
            engine.discardSourceZoom?.();
            sourceView.current = undefined;
          }
        });
      });
    } else apply();
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      engine.hoverBlock?.(null);
    };
  }, [readingMode, paneMode, engine, active, reflow, blocks, doc.id]);
  const restoreReflow = () => {
    if (
      !active ||
      !state.current.reflow ||
      reflowRestored.current ||
      !pane.current
    )
      return;
    const anchor = reading.current;
    if (anchor && !targetNode(anchor.blockId)) return;
    if (!anchor && doc.progress?.type === "pdf" && !progressSeeded.current)
      return;
    if (!anchor && !visibleBlocks.length) {
      pane.current.scrollTop = 0;
      return;
    }
    reflowRestored.current = true;
    if (anchor) {
      reading.current = anchor;
      followTranslation(anchor);
      const block = blocks.find((block) => block.id === anchor.blockId);
      if (block) pinPage(block.page);
      pendingRestore.current = false;
      publishReading(anchor);
    } else {
      recordReading({ blockId: visibleBlocks[0].id, fraction: 0 });
      pane.current.scrollTop = 0;
      pendingRestore.current = false;
    }
  };
}
