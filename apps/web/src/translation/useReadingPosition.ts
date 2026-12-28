import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import type {
  Document as ReaderDocument,
  DocumentLocation,
  PDFBlock,
  PDFReadingAnchor,
  ReaderAdapter,
} from "@neoread/core";

import type { useReadingSession } from "./useReadingSession";
/** A jump pins the chapter until scrolling settles. */
const pinHold = 800;
export function useReadingPosition({
  readingSession,
  doc,
  engine,
  active,
  mode,
  reflow,
}: {
  readingSession: ReturnType<typeof useReadingSession>;
  doc: ReaderDocument;
  engine: ReaderAdapter | undefined;
  active: boolean;
  mode: "source" | "parallel" | "translation";
  reflow: boolean;
}) {
  const {
    state,
    reading,
    progressSeeded,
    pane,
    targetNode,
    cancelTranslationMotion,
  } = readingSession; // The page whose chapter the book toolbar describes. A click or jump pins
  // it; afterwards scrolling moves it to the paragraph mid-view.
  const [chapterPage, setChapterPage] = useState(
    doc.progress?.type === "pdf" ? doc.progress.page : 1,
  );
  const pinnedAt = useRef(0);
  const pageTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const pinPage = (page: number) => {
    pinnedAt.current = performance.now();
    clearTimeout(pageTimer.current);
    setChapterPage(page);
  };
  const driftPage = (page: number) => {
    if (performance.now() - pinnedAt.current < pinHold) return;
    clearTimeout(pageTimer.current);
    pageTimer.current = setTimeout(() => setChapterPage(page), 200);
  };
  useEffect(() => () => clearTimeout(pageTimer.current), []);
  const recordReading = (anchor: PDFReadingAnchor) => {
    const block = state.current.blockById.get(anchor.blockId);
    if (block) driftPage(block.page);
    reading.current = anchor;
    progressSeeded.current = true;
  };
  const blockLocation = (block: PDFBlock, fraction = 0.5) => ({
    type: "pdf" as const,
    page: block.page,
    x: block.bounds.x,
    y: block.bounds.y + fraction * block.bounds.height,
    reflowPosition: { page: block.page, blockId: block.id },
    ...(state.current.reflow ? { reflowBlockId: block.id } : {}),
  });
  const blocks = state.current.blocks;
  const parsedPages = useMemo(
    () => blocks.reduce((last, block) => Math.max(last, block.page), 1),
    [blocks],
  );
  const publishLocation = (location: DocumentLocation) => {
    state.current.events.location(
      location,
      location.page / (engine?.getPageCount?.() || parsedPages),
    );
  };
  const publishReading = (anchor: PDFReadingAnchor) => {
    const block = state.current.blockById.get(anchor.blockId);
    if (!block) return;
    publishLocation(blockLocation(block, anchor.fraction));
  };
  useLayoutEffect(() => {
    if (!active) return;
    const host = pane.current;
    if (!host) return;
    // Measure the panel, not the pane: the pane's own half-height padding
    // would keep it from shrinking when the panel gets shorter.
    const frame = host.parentElement ?? host;
    let height: number | undefined;
    const resize = () => {
      // Width-only changes (dragging the parallel divider) leave the inset and
      // the reading block's offset unchanged; skip the block scan and layout reads.
      if (frame.clientHeight === height) return;
      const initialized = height !== undefined;
      height = frame.clientHeight;
      const id = reading.current?.blockId;
      const node = id ? targetNode(id) : undefined;
      const before = node?.getBoundingClientRect().top;
      host.style.setProperty("--translation-inset", `${height / 2}px`);
      if (initialized && node && before !== undefined)
        host.scrollTop += node.getBoundingClientRect().top - before;
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(frame);
    return () => {
      observer.disconnect();
      cancelTranslationMotion();
    };
  }, [mode, doc.id, active, reflow]);
  return {
    chapterPage,
    pinPage,
    driftPage,
    recordReading,
    blockLocation,
    publishLocation,
    publishReading,
  };
}
