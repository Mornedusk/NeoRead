import { useLayoutEffect, useMemo, useRef } from "react";

import type {
  DocumentLocation,
  PDFBlock,
  PDFReadingAnchor,
  ReaderAdapter,
  ReaderTheme,
} from "@neoread/core";
import { isPDFPageDecoration } from "@neoread/core";

import { toast } from "sonner";

import { firstRowBelow, overlap, ScrollGeometry } from "../readers/pdf-reading";
import { animatePDFScroll } from "../readers/pdf-scroll";
import { layoutSettled } from "../motion";

import type { ReadingMode } from "./reading-mode";
import { useStableHandlers } from "./useStableHandlers";

import type { Dispatch, SetStateAction } from "react";
import type { useReadingSession } from "./useReadingSession";
import type { useReadingPosition } from "./useReadingPosition";
import type { useTranslationContent } from "./useTranslationContent";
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
  engine: ReaderAdapter | undefined;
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
    sourceReturnOperation,
    pendingRestore,
    reflowRestored,
    deferredFocus,
    selecting,
    scrollFrame,
    syncEnabledRef,
    setSyncEnabled,
  } = readingSession;
  const { pinPage, recordReading, publishLocation, publishReading } =
    readingPosition;
  const { visibleBlocks, byId, error } = translationContent;
  const geometry = useMemo(() => new ScrollGeometry(), []);
  useLayoutEffect(() => {
    const host = pane.current;
    if (!host) return;
    const rows = visibleBlocks.flatMap((block) => targetNode(block.id) ?? []);
    // Loading an embedded PDF font invalidates the entire Chromium document.
    // Only in parallel view, give the browser exact sizes for offscreen text.
    // Keep image rows live so late intrinsic dimensions always affect layout.
    const text = new Map<HTMLElement, HTMLElement>();
    if (paneMode === "parallel") {
      for (const row of rows) {
        if (row.dataset.blockKind === "image") continue;
        const body = row.querySelector<HTMLElement>(
          ":scope > .translation-body",
        );
        if (body) text.set(row, body);
      }
    }
    const unlock = () => {
      for (const body of text.values()) {
        body.style.contentVisibility = "";
        body.style.containIntrinsicBlockSize = "";
      }
    };
    geometry.observe(host, rows, {
      beforeResize: unlock,
      measured(boxes) {
        for (const [row, body] of text) {
          const height = boxes.get(row)?.height;
          if (
            !height ||
            (body.style.contentVisibility !== "auto" &&
              body.querySelector("img"))
          )
            continue;
          body.style.containIntrinsicBlockSize = height + "px";
          body.style.contentVisibility = "auto";
        }
      },
    });
    return () => {
      geometry.disconnect();
      unlock();
    };
  }, [visibleBlocks, paneMode, reflow, theme, geometry, pane, error]);
  // Streaming replaces individual translations. Release only that paragraph's
  // measured size before layout. ResizeObserver propagates a changed height
  // to every later offset, without tearing down the whole column.
  const previous = useRef(byId);
  useLayoutEffect(() => {
    const prior = previous.current;
    previous.current = byId;
    if (paneMode !== "parallel" || prior === byId) return;
    for (const block of visibleBlocks) {
      if (prior.get(block.id) === byId.get(block.id)) continue;
      const body = targetNode(block.id)?.querySelector<HTMLElement>(
        ":scope > .translation-body",
      );
      if (body) body.style.contentVisibility = "";
    }
  }, [byId, paneMode, visibleBlocks]);
  const followTranslation = (
    anchor: PDFReadingAnchor,
    sentenceIndex?: number,
    options: { smooth?: boolean; center?: boolean } = {},
  ) => {
    const node = targetNode(anchor.blockId),
      host = pane.current;
    if (!node || !host) return;
    control.current.following("translation");
    const target =
      sentenceIndex === undefined
        ? node
        : (node.querySelector<HTMLElement>(
            `[data-sentence="${sentenceIndex}"]`,
          ) ?? node);
    if (
      translationMotion.current.moving &&
      translationMotion.current.blockId === anchor.blockId &&
      !options.center
    )
      return;
    // Only row anchors belong to the scroll index. Direct focus and
    // sentence jumps need the target's current, possibly nested, box.
    const v = geometry.read(host, options.center || sentenceIndex !== undefined);
    const r = v.rect(target);
    if (!r) return;
    const top =
      r.top -
      (options.center
        ? Math.max(0, (v.height - r.height) / 2)
        : v.height * 0.5 -
          (sentenceIndex === undefined ? r.height * anchor.fraction : 0));
    cancelTranslationMotion();
    if (!options.smooth) {
      host.scrollTop = top;
      return;
    }
    const motion = translationMotion.current;
    const operation = motion.operation;
    motion.moving = true;
    motion.blockId = anchor.blockId;
    return animatePDFScroll(
      host,
      options.center
        ? r.left + r.width / 2 - host.clientWidth / 2
        : v.left,
      top,
      () => operation !== motion.operation || pane.current !== host,
      () => {},
    ).finally(() => {
      if (operation === motion.operation) {
        motion.moving = false;
        // Ignore the last programmatic scroll event; fresh input releases this.
        control.current.following("translation");
      }
    });
  };
  const focusBlock = (block: PDFBlock, origin: "source" | "translation") => {
    settled.cancel();
    input(origin);
    const motion = explicitFocus.current;
    const operation = motion.operation;
    motion.moving = true;
    setFocusedBlock(block.id);
    const anchor = { blockId: block.id, fraction: 0.5 };
    pinPage(block.page);
    recordReading(anchor);
    // Both panels center their own geometry; a tall translation must not shift
    // a short original away from its center (or vice versa).
    const source =
      mode !== "translation" && !reflow
        ? engine?.focusBlock?.(block.id, mode)
        : undefined;
    const translated =
      mode !== "source" || reflow
        ? followTranslation(anchor, undefined, { smooth: true, center: true })
        : undefined;
    const completed = Promise.all([source, translated])
      .catch((e) => toast.error(e.message))
      .finally(() => {
        if (operation === motion.operation) {
          motion.moving = false;
          setFocusedBlock(undefined);
          control.current.following(origin);
        }
      });
    publishReading(anchor);
    return completed;
  };
  const focusTranslation = (block: PDFBlock) => {
    void focusBlock(block, "translation");
  };
  const locationBlock = (location: DocumentLocation) => {
    if (location.type !== "pdf") return;
    const readable = state.current.blocks.filter(
      (b) => !isPDFPageDecoration(b),
    );
    const linked =
      (location.reflowPosition?.page === location.page
        ? location.reflowPosition.blockId
        : undefined) ??
      location.reflowBlockId ??
      location.translation?.blockId ??
      location.sourceAnchors?.[0]?.blockId ??
      location.sentenceLink?.parts[0]?.blockId;
    const page = readable.filter((b) => b.page === location.page);
    // Saved selections carry rects rather than x/y; the first marked line
    // decides the paragraph, never the page origin.
    const rect = location.rects?.[0] ?? location.sourceAnchors?.[0]?.bounds;
    const covering =
      rect &&
      page
        .map((b) => ({ block: b, area: overlap(rect, b.bounds) }))
        .filter((c) => c.area > 0)
        .sort((a, b) => b.area - a.area)[0]?.block;
    const x = location.x ?? (rect ? rect.x + rect.width / 2 : 0),
      y = location.y ?? (rect ? rect.y + rect.height / 2 : 0);
    return (
      readable.find((b) => b.id === linked) ??
      covering ??
      page.sort((a, b) => {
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
  const startJump = () => {
    settled.cancel();
    input(mode === "translation" || reflow ? "translation" : "source");
  };
  const go = async (location: DocumentLocation, jump = false) => {
    startJump();
    const operation = explicitFocus.current.operation;
    pinPage(location.page);
    const block = locationBlock(location);
    if (block) {
      const anchor = {
        blockId: block.id,
        fraction:
          location.y === undefined
            ? 0
            : Math.max(
                0,
                Math.min(
                  1,
                  (location.y - block.bounds.y) / (block.bounds.height || 1),
                ),
              ),
      };
      recordReading(anchor);
      followTranslation(anchor, location.translation?.sentenceIndexes[0]);
      publishReading(anchor);
    } else {
      reading.current = undefined;
      progressSeeded.current = true;
      publishLocation(location);
    }
    if (!reflow) {
      explicitFocus.current.moving = true;
      try {
        await (jump && engine?.jumpToAnnotation
          ? engine.jumpToAnnotation(location)
          : engine?.goTo(location));
      } finally {
        if (operation === explicitFocus.current.operation)
          explicitFocus.current.moving = false;
      }
    }
    if (!jump || !block) return;
    // A zoom or a late translation can move the destination during the jump.
    await layoutSettled();
    if (operation === explicitFocus.current.operation)
      followTranslation(
        reading.current ?? { blockId: block.id, fraction: 0 },
        location.translation?.sentenceIndexes[0],
      );
  };
  // A distant jump can relayout the PDF pages. Let it settle before focus.
  const focusRequest = useRef(0);
  const focus = async (location: DocumentLocation) => {
    const block = locationBlock(location);
    const request = ++focusRequest.current;
    if (block && !facade.current?.isNear?.(location)) {
      await go(location);
      // Reader input while the layout settles supersedes this jump.
      const operation = explicitFocus.current.operation;
      await layoutSettled();
      if (
        request !== focusRequest.current ||
        operation !== explicitFocus.current.operation
      )
        return;
    }
    const completed = block
      ? focusBlock(
          block,
          state.current.mode === "translation" || state.current.reflow
            ? "translation"
            : "source",
        )
      : go(location);
    const operation = explicitFocus.current.operation;
    await completed;
    if (operation !== explicitFocus.current.operation) return;
    if (
      location.type === "pdf" &&
      !(location.translation && location.quoteContext) &&
      mode !== "translation" &&
      !reflow
    )
      engine?.flashReference?.(location, location.quote ?? "");
  };
  const input = (active: typeof side.current, automatic = false) => {
    if (!automatic && sourceView.current) {
      if (readingMode !== "source") sourceView.current.changedFrom = active;
      else if (sourceReturnOperation.current !== undefined) {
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
    explicitFocus.current.operation++;
    explicitFocus.current.moving = false;
    setFocusedBlock(undefined);
    side.current = active;
    control.current.input(active);
  };
  const captureTranslatedReading = () => {
    if (
      selecting.current ||
      explicitFocus.current.moving ||
      translationMotion.current.moving ||
      !pane.current ||
      (reflow && !!reading.current && !reflowRestored.current) ||
      !control.current.canFollow("translation")
    )
      return;
    const v = geometry.read(pane.current),
      y = v.top + v.height * 0.5;
    const match = firstRowBelow(visibleBlocks, y, (block) =>
      v.rect(targetNode(block.id)),
    );
    if (!match) return;
    const { index, rect } = match;
    const anchor = {
      blockId: visibleBlocks[index].id,
      fraction: Math.max(0, Math.min(1, (y - rect.top) / (rect.height || 1))),
    };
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
      void followTranslation(anchor, undefined, { smooth: true });
    } else {
      control.current.following("source");
      void engine?.followBlock?.(anchor).catch((e) => toast.error(e.message));
    }
  };
  return {
    followTranslation,
    focusBlock,
    focusTranslation,
    locationBlock,
    startJump,
    go,
    focus,
    input,
    translatedScroll,
    changeMode,
    activePopup,
    toggleSync,
  };
}
