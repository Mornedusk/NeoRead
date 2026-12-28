import { useLayoutEffect } from "react";

import type {
  Document as ReaderDocument,
  PDFBlock,
  ReaderAdapter,
  ReaderEvents,
} from "@neoread/core";

import { NavigationToken } from "../readers/navigation-token";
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
    sourceReturnToken,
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
  } = readingSession;
  const { locationBlock, input, followTranslation } = readingSync;
  const { hoverOwner, paragraphHover } = paragraphTools;
  const { setChapterPage, publishReading, recordReading } = readingPosition;
  const { visibleBlocks } = translationContent;
  useLayoutEffect(() => {
    if (progressSeeded.current || reading.current) return;
    if (doc.progress?.type !== "pdf") {
      progressSeeded.current = true;
      return;
    }
    // A saved block beyond the parsed prefix is still pending, not a blank page.
    const saved = doc.progress.reflowPosition;
    if (
      saved?.page === doc.progress.page &&
      !state.current.blockById.has(saved.blockId) &&
      saved.page > readingPosition.parsedPages
    )
      return;
    const block =
      paneMode === "translation"
        ? readingSync.readableLocation(doc.progress)
        : locationBlock(doc.progress);
    if (!block && visibleBlocks.length && paneMode !== "translation") {
      readingSync.recordNative(doc.progress);
      return;
    }
    if (!block) return;
    reading.current = {
      blockId: block.id,
      fraction:
        block.page !== doc.progress.page
          ? 0
          : doc.progress.y === undefined
            ? 0.5
            : Math.max(
                0,
                Math.min(
                  1,
                  (doc.progress.y - block.bounds.y) /
                    (block.bounds.height || 1),
                ),
              ),
    };
    progressSeeded.current = true;
  }, [blocks, doc.id, paneMode]);
  useLayoutEffect(() => {
    input(paneMode === "translation" ? "translation" : "source", true);
    if (!active && sourceReturnToken.current !== undefined) {
      engine?.discardSourceZoom?.();
      sourceView.current = undefined;
      sourceReturnToken.current = undefined;
    }
    cancelAnimationFrame(scrollFrame.current);
    scrollFrame.current = 0;
    pendingRestore.current = true;
    reflowRestored.current = false;

    engine?.cancelBlockFocus?.();
    setPopup(undefined);
    return () => {
      cancelAnimationFrame(scrollFrame.current);
      scrollFrame.current = 0;
      cancelTranslationMotion();
      deferredFocus.cancel();
      explicitFocus.current.token?.cancel();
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
    const native = readingPosition.nativeLocation.current;
    const saved = reading.current;
    const savedBlock = saved && state.current.blockById.get(saved.blockId);
    if (paneMode !== "source" && pendingRestore.current) {
      const target = native
        ? readingSync.readableLocation(native)
        : savedBlock && readingSync.readableBlock(savedBlock);
      if (target && (native || target.id !== saved?.blockId))
        recordReading({ blockId: target.id, fraction: 0 });
    }
    const anchor = readingPosition.nativeLocation.current
      ? undefined
      : reading.current;
    const token = (explicitFocus.current.token ??= new NavigationToken());
    const stale = () => cancelled || token.cancelled;
    // Late parsed blocks can restart this effect before the two layout frames
    // finish. Keep the original token until the return actually runs.
    if (paneMode !== "source") sourceReturnToken.current = undefined;
    else if (layoutChanged && sourceView.current)
      sourceReturnToken.current = token;
    const sourceToken = sourceReturnToken.current;
    const restoringSource = sourceToken !== undefined;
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
            const block =
              current && state.current.blockById.get(current.blockId);
            if (block && current) {
              setChapterPage(block.page);
              publishReading(current);
            }
            return;
          }
        }
        if (restored === undefined) {
          // Keep the usual fit-width path when there was no source snapshot.
          events.zoom?.("width");
          await engine.setTheme({ ...state.current.theme, zoom: "width" });
          if (stale()) return;
        }
      }
      if (anchor && !state.current.blockById.has(anchor.blockId)) return;
      if (!anchor && doc.progress?.type === "pdf" && !progressSeeded.current)
        return;
      if (mode !== "translation" && anchor) {
        await engine.followBlock?.(anchor);
      }
      if (stale()) return;
      pendingRestore.current = false;
      if (anchor) {
        if (mode !== "source") followTranslation(anchor);
        const block = state.current.blockById.get(anchor.blockId);
        if (block) setChapterPage(block.page);
        publishReading(anchor);
      }
    };
    const apply = () =>
      void restore().catch((e) => {
        if (!stale()) toast.error(e.message);
      });
    let frame = 0;
    if (layoutChanged || restoringSource) {
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          if (cancelled) return;
          if (restoringSource) sourceReturnToken.current = undefined;
          if (!stale() && !sourceToken?.cancelled) apply();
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
    if (
      readingPosition.nativeLocation.current ||
      (anchor && !readingSync.geometry.has(anchor.blockId))
    )
      return;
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
      const block = state.current.blockById.get(anchor.blockId);
      if (block) setChapterPage(block.page);
      pendingRestore.current = false;
      publishReading(anchor);
    } else {
      recordReading({ blockId: visibleBlocks[0].id, fraction: 0 });
      pane.current.scrollTop = 0;
      pendingRestore.current = false;
    }
  };
}
