import { flushSync } from "react-dom";
import { useTranslationGeometry } from "./useTranslationGeometry";

import type {
  DocumentLocation,
  ReaderSelection,
  PDFBlock,
  PDFReadingAnchor,
  ReaderTheme,
} from "@neoread/core";
import { useMemo } from "react";

import { toast } from "sonner";

import { overlap } from "../readers/pdf-reading";
import {
  NavigationToken,
  type NavigationCommands,
  type NavigationEngine,
} from "../readers/navigation-token";
import { animatePDFScroll } from "../readers/pdf-scroll";
import { layoutSettled } from "../motion";

import type { ReadingMode } from "./reading-mode";
import { useStableHandlers } from "./useStableHandlers";

import type { Dispatch, SetStateAction } from "react";
import type { useReadingSession } from "./useReadingSession";
import type { useReadingPosition } from "./useReadingPosition";
import type { useTranslationContent } from "./useTranslationContent";
type Pane = "source" | "translation";
type Jump = { token: NavigationToken; source?: NavigationCommands };

function coveredBlock(page: PDFBlock[], rect?: PDFBlock["bounds"]) {
  if (!rect) return;
  let best: PDFBlock | undefined,
    area = 0;
  for (const b of page) {
    const value = overlap(rect, b.bounds);
    if (value > area) {
      best = b;
      area = value;
    }
  }
  return best;
}
export function useReadingSync({
  readingSession,
  readingPosition,
  translationContent,
  mode,
  reflow,
  engine,
  readingMode,
  paneMode,
  theme,
  setPopup,
  onReadingModeChange,
  popup,
}: {
  readingSession: ReturnType<typeof useReadingSession>;
  readingPosition: ReturnType<typeof useReadingPosition>;
  translationContent: ReturnType<typeof useTranslationContent>;
  mode: "source" | "parallel" | "translation";
  reflow: boolean;
  engine: NavigationEngine | undefined;
  readingMode: ReadingMode;
  paneMode: "source" | "parallel" | "translation";
  theme: ReaderTheme;
  setPopup: Dispatch<
    SetStateAction<{ block: PDFBlock; rect: DOMRect } | undefined>
  >;
  onReadingModeChange: (mode: ReadingMode) => void;
  popup: { block: PDFBlock; rect: DOMRect } | undefined;
}) {
  const {
    targetNode,
    pane,
    control,
    translationMotion,
    cancelTranslationMotion,
    settled,
    explicitFocus,
    setFocusedBlock,
    state,
    reading,
    progressSeeded,
    facade,
    side,
    sourceView,
    sourceReturnToken,
    pendingRestore,
    reflowRestored,
    deferredFocus,
    selecting,
    scrollFrame,
    syncEnabledRef,
    setSyncEnabled,
  } = readingSession;
  const { setChapterPage, recordReading, publishLocation, publishReading } =
    readingPosition;
  const { isParsed, waiting, waitForPage, cancelWait, focusLocation } =
    readingPosition;
  const { byId } = translationContent;
  const geometry = useTranslationGeometry(
    readingSession,
    translationContent,
    paneMode,
    reflow,
    theme,
    engine,
  );
  const followTranslation = (
    anchor: PDFReadingAnchor,
    options: {
      smooth?: boolean;
      center?: boolean;
      token?: NavigationToken;
    } = {},
  ) => {
    const requested = state.current.blockById.get(anchor.blockId);
    const block = requested && readableBlock(requested);
    if (!block) return;
    if (block.id !== anchor.blockId) {
      anchor = { blockId: block.id, fraction: 0 };
    }
    const node = targetNode(anchor.blockId),
      host = pane.current;
    if (!host || options.token?.cancelled) return;
    control.current.following("translation");
    if (
      translationMotion.current?.blockId === anchor.blockId &&
      !options.center
    )
      return;
    cancelTranslationMotion();
    geometry.lock({ anchor, center: options.center });
    if (!node && options.token) {
      flushSync(geometry.align);
      return;
    }
    if (!node || !options.smooth) {
      geometry.align();
      return;
    }
    const position = geometry.position();
    if (!position) return;
    const token = options.token ?? new NavigationToken();
    translationMotion.current = { token, blockId: anchor.blockId };
    return animatePDFScroll(
      host,
      position.left,
      position.top,
      () => token.cancelled || pane.current !== host,
      () => {},
    ).finally(() => {
      if (!token.cancelled) {
        translationMotion.current = undefined;
        geometry.align();
        // Ignore the last programmatic scroll event; fresh input releases this.
        control.current.following("translation");
      }
    });
  };
  // Acquire once, before resolving a citation or waiting for PDF.js. Substeps
  // receive the same command even when the reader changes during an await.
  const runJump = async (
    run: (jump: Jump) => Promise<void>,
    origin: Pane = mode === "translation" || reflow ? "translation" : "source",
  ) => {
    settled.cancel();
    input(origin);
    const token = new NavigationToken();
    const motion = explicitFocus.current;
    motion.token = token;
    motion.moving = true;
    token.onCancel(() => {
      motion.moving = false;
      if (translationMotion.current?.token === token)
        translationMotion.current = undefined;
      setFocusedBlock(undefined);
    });
    const source = engine?.beginNavigation?.(token) ?? engine;
    try {
      if (!token.cancelled) await run({ token, source });
    } catch (error) {
      if (!token.cancelled) {
        token.cancel();
        throw error;
      }
    } finally {
      if (!token.cancelled) {
        motion.moving = false;
        setFocusedBlock(undefined);
      }
    }
  };
  const centerBlock = async (
    { token, source }: Jump,
    requested: PDFBlock,
    origin: Pane,
  ) => {
    if (token.cancelled) return;
    const block = paneMode === "source" ? requested : readableBlock(requested);
    if (!block) return;
    setFocusedBlock(block.id);
    const anchor = { blockId: block.id, fraction: 0.5 };
    // Center both panels independently, even if the paragraphs differ in height.
    await Promise.all([
      mode !== "translation" && !reflow && source?.focusBlock?.(block.id, mode),
      (mode !== "source" || reflow) &&
        followTranslation(anchor, {
          smooth: true,
          center: true,
          token,
        }),
    ]);
    if (token.cancelled) return;
    control.current.following(origin);
    recordReading(anchor);
    publishReading(anchor);
  };
  const focusBlock = (block: PDFBlock, origin: Pane) =>
    runJump((jump) => centerBlock(jump, block, origin), origin).catch((e) =>
      toast.error(e.message),
    );
  const followSelection = (value: ReaderSelection, origin: Pane) => {
    if (paneMode !== "parallel" || !syncEnabledRef.current) return;
    const loc = value.location;
    const block =
      origin === "source"
        ? coveredBlock(pages.get(loc.page) ?? [], loc.rects?.[0])
        : locationBlock(loc);
    if (!block || !state.current.blockById.has(block.id)) return;
    const anchor = { blockId: block.id, fraction: 0.5 };
    void runJump(async ({ source, token }) => {
      if (origin === "translation") {
        control.current.following("source");
        await source?.followBlock?.(anchor);
      } else {
        setFocusedBlock(block.id);
        await followTranslation(anchor, { smooth: true, token });
      }
    }, origin).catch((e) => toast.error(e.message));
  };
  const focusTranslation = (block: PDFBlock) => {
    void focusBlock(block, "translation");
  };
  const readable = translationContent.visibleBlocks;
  const pages = useMemo(() => {
    const map = new Map<number, PDFBlock[]>();
    for (const block of readable) {
      if (!block.image && !block.text.trim()) continue;
      let page = map.get(block.page);
      if (!page) map.set(block.page, (page = []));
      page.push(block);
    }
    return map;
  }, [readable]);
  const pageNumbers = useMemo(
    () => Array.from(pages.keys()).sort((a, b) => a - b),
    [pages],
  );
  function readablePage(page: number, direction: -1 | 0 | 1 = 0) {
    if (direction) {
      const last = engine?.getPageCount?.() || readingPosition.lastPage;
      let next = (waiting?.location.page ?? page) + direction;
      while (next >= 1 && next <= last) {
        if (pages.has(next) || !isParsed(next)) return next;
        next += direction;
      }
      return;
    }
    if (!isParsed(page)) return;
    let lo = 0,
      hi = pageNumbers.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (pageNumbers[mid] < page) lo = mid + 1;
      else hi = mid;
    }
    const left = pageNumbers[lo - 1],
      right = pageNumbers[lo];
    return right === undefined || page - left < right - page ? left : right;
  }
  function staleAnchor(location: DocumentLocation) {
    const anchor =
      location.translation?.ranges[0] ?? location.sourceAnchors?.[0];
    return (
      location.unresolved ||
      !!(
        anchor?.sourceHash &&
        byId.get(anchor.blockId)?.sourceHash !== anchor.sourceHash
      )
    );
  }
  const locationBlock = (location: DocumentLocation) => {
    if (location.type !== "pdf" || staleAnchor(location)) return;
    const linked =
      (location.reflowPosition?.page === location.page
        ? location.reflowPosition.blockId
        : undefined) ??
      location.reflowBlockId ??
      location.translation?.ranges[0]?.blockId ??
      location.sourceAnchors?.[0]?.blockId;
    const page = pages.get(location.page) ?? [];
    if (linked) {
      const exact = page.find((b) => b.id === linked);
      if (exact || location.translation || location.sourceAnchors?.length)
        return exact;
    }
    // Saved selections carry rects rather than x/y; the first marked line
    // decides the paragraph, never the page origin.
    const rect = location.rects?.[0] ?? location.sourceAnchors?.[0]?.bounds;
    const covering = coveredBlock(page, rect);
    const x = location.x ?? (rect ? rect.x + rect.width / 2 : 0),
      y = location.y ?? (rect ? rect.y + rect.height / 2 : 0);
    return (
      covering ??
      page.slice().sort((a, b) => {
        const distance = (block: PDFBlock) =>
          Math.max(
            block.bounds.y - y,
            y - block.bounds.y - block.bounds.height,
            0,
          ) +
          Math.max(
            block.bounds.x - x,
            x - block.bounds.x - block.bounds.width,
            0,
          ) *
            2;
        return distance(a) - distance(b);
      })[0]
    );
  };
  function readableLocation(location: DocumentLocation) {
    const page = readablePage(location.page);
    if (page === undefined) return;
    return page === location.page
      ? locationBlock(location)
      : pages.get(page)?.[0];
  }
  function readableBlock(block: PDFBlock) {
    return (
      pages.get(block.page)?.find((b) => b.id === block.id) ??
      readableLocation(readingPosition.blockLocation(block))
    );
  }
  function recordNative(location: DocumentLocation) {
    focusLocation(location);
    readingPosition.nativeLocation.current = location;
    const block = readableLocation(location);
    reading.current = block && { blockId: block.id, fraction: 0 };
    progressSeeded.current = true;
    setChapterPage(location.page);
  }
  function locationAnchor(
    block: PDFBlock,
    location: DocumentLocation,
    defaultFraction = 0,
  ) {
    return {
      blockId: block.id,
      fraction:
        block.page !== location.page
          ? 0
          : location.y === undefined
            ? defaultFraction
            : Math.max(
                0,
                Math.min(
                  1,
                  (location.y - block.bounds.y) / (block.bounds.height || 1),
                ),
              ),
    };
  }
  function landOnBlock(
    block: PDFBlock,
    location: DocumentLocation,
    defaultFraction = 0,
    token?: NavigationToken,
  ) {
    const anchor = locationAnchor(block, location, defaultFraction);
    recordReading(anchor);
    pendingRestore.current = false;
    reflowRestored.current = true;
    followTranslation(anchor, {
      token,
    });
    publishReading(anchor);
  }
  const move = async (
    { token, source }: Jump,
    location: DocumentLocation,
    {
      annotation = false,
      sourceLocation = location,
    }: { annotation?: boolean; sourceLocation?: DocumentLocation } = {},
  ) => {
    if (token.cancelled) return;
    // Only the historical page survives a reused block ID.
    if (staleAnchor(location)) {
      location = { type: "pdf", page: location.page };
      sourceLocation = location;
    }
    if (!reflow && mode !== "translation") {
      await (annotation && source?.jumpToAnnotation
        ? source.jumpToAnnotation(sourceLocation)
        : source?.goTo(sourceLocation));
      if (token.cancelled) return;
    }
    const block =
      paneMode === "translation"
        ? readableLocation(location)
        : locationBlock(location);
    if (!block) {
      if (paneMode === "translation") {
        waitForPage(location);
        return;
      }
      recordNative(location);
      publishLocation(location);
      return;
    }
    // A zoom or a late translation can move the destination during the jump.
    if (annotation) {
      await layoutSettled();
      if (token.cancelled) return;
    }
    landOnBlock(block, location, 0, token);
  };
  const go = (location: DocumentLocation, annotation = false) =>
    runJump((jump) => move(jump, location, { annotation }));

  const focus = (location: DocumentLocation, searchSide?: Pane) =>
    runJump(async (jump) => {
      const { token, source } = jump;
      const block = locationBlock(location);
      if (block) {
        if (!facade.current?.isNear?.(location)) {
          // Only pre-position the PDF. Publish the destination after focus.
          if (!reflow) await source?.goTo(location);
          if (token.cancelled) return;
          await layoutSettled();
          if (token.cancelled) return;
        }
        await centerBlock(jump, block, side.current);
      } else {
        await move(jump, location);
      }
      if (
        !token.cancelled &&
        searchSide !== "translation" &&
        !location.translation &&
        !staleAnchor(location) &&
        mode !== "translation" &&
        !reflow
      )
        engine?.flashReference?.(location, location.quote ?? "");
    });
  const input = (active: typeof side.current, automatic = false) => {
    geometry.lock();
    if (!automatic) {
      cancelWait();
      progressSeeded.current = true;
      if (waiting) {
        const current =
          reading.current &&
          state.current.blockById.get(reading.current.blockId);
        const location = current
          ? readingPosition.blockLocation(current)
          : engine?.getLocation();
        if (location) focusLocation(location);
      }
    }
    if (!automatic && sourceView.current) {
      if (readingMode !== "source") sourceView.current.changedFrom = active;
      else if (sourceReturnToken.current !== undefined) {
        // Drop the snapshot before another mode change can cancel the frame.
        engine?.discardSourceZoom?.();
        sourceView.current = undefined;
      }
    }
    if (active === "translation") settled.cancel();
    pendingRestore.current = false;
    reflowRestored.current = true;
    deferredFocus.cancel();
    cancelTranslationMotion();
    if (
      explicitFocus.current.moving ||
      (active === "translation" && side.current === "source")
    )
      engine?.cancelBlockFocus?.();
    explicitFocus.current.token?.cancel();
    explicitFocus.current.token = undefined;
    side.current = active;
    control.current.input(active);
  };
  const captureTranslatedReading = () => {
    if (
      waiting ||
      selecting.current ||
      explicitFocus.current.moving ||
      translationMotion.current ||
      !pane.current ||
      (reflow && !!reading.current && !reflowRestored.current) ||
      !control.current.canFollow("translation")
    )
      return;
    const anchor = geometry.capture(pane.current);
    if (!anchor) return;
    recordReading(anchor);
    return anchor;
  };
  const { readFrame } = useStableHandlers({
    readFrame() {
      scrollFrame.current = 0;
      const anchor = captureTranslatedReading();
      if (!anchor) return;
      publishReading(anchor);
      if (mode === "parallel" && !reflow && syncEnabledRef.current) {
        control.current.following("source");
        void engine?.followBlock?.(anchor);
      }
    },
  });
  const translatedScroll = () => {
    geometry.refresh();
    if (!scrollFrame.current && control.current.canFollow("translation"))
      scrollFrame.current = requestAnimationFrame(readFrame);
  };
  const changeMode = (value: ReadingMode) => {
    if (value === readingMode) return;
    // A mode switch can unmount the viewport before its scheduled frame.
    if (scrollFrame.current) captureTranslatedReading();
    if (
      paneMode === "source" &&
      syncEnabledRef.current &&
      engine &&
      !sourceView.current
    ) {
      sourceView.current = { anchor: reading.current };
      engine.captureSourceZoom?.();
    }
    input(
      value === "translation" ||
        value === "reflow" ||
        (value === "source" && theme.sourceReflow === true)
        ? "translation"
        : "source",
      true,
    );
    cancelAnimationFrame(scrollFrame.current);
    scrollFrame.current = 0;
    engine?.cancelBlockFocus?.();
    setPopup(undefined);
    onReadingModeChange(value);
  };
  const activePopup = popup && byId.get(popup.block.id);
  const toggleSync = () => {
    const enabled = !syncEnabledRef.current;
    syncEnabledRef.current = enabled;
    setSyncEnabled(enabled);
    // Stop pending follow animations before changing the synchronization policy.
    input(side.current, true);
    engine?.cancelBlockFocus?.();
    const anchor = reading.current;
    if (!enabled || mode !== "parallel" || !anchor) return;
    if (side.current === "source") {
      void followTranslation(anchor, { smooth: true });
    } else {
      control.current.following("source");
      void engine?.followBlock?.(anchor).catch((e) => toast.error(e.message));
    }
  };
  return {
    geometry,
    landOnBlock,
    locationAnchor,
    readableLocation,
    readableBlock,
    recordNative,
    readablePage,
    pages,
    followTranslation,
    followSelection,
    focusBlock,
    focusTranslation,
    locationBlock,
    runJump,
    move,
    centerBlock,
    go,
    focus,
    input,
    translatedScroll,
    changeMode,
    activePopup,
    toggleSync,
  };
}
