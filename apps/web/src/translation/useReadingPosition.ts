import { useLayoutEffect, useMemo, useRef, useState } from "react";

import type {
  Document as ReaderDocument,
  DocumentLocation,
  PDFBlock,
  PDFReadingAnchor,
  ReaderAdapter,
} from "@neoread/core";

import type { useReadingSession } from "./useReadingSession";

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
    outline,
    progressSeeded,
    pane,

    cancelTranslationMotion,
  } = readingSession;
  const [chapterPage, setChapterPage] = useState(
    doc.progress?.type === "pdf" ? doc.progress.page : 1,
  );
  // The session owns a fresh outline ref for each document. An empty result
  // is ready for heading inference, unlike the initial, unresolved outline.
  const [loadedOutline, setLoadedOutline] = useState<typeof outline.current>();

  // The PDF can stop on a page with no text counterpart.
  const nativeLocation = useRef<DocumentLocation | undefined>(undefined);
  const recordReading = (anchor: PDFReadingAnchor) => {
    const block = state.current.blockById.get(anchor.blockId);
    if (block) setChapterPage(block.page);
    nativeLocation.current = undefined;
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

      height = frame.clientHeight;
      host.style.setProperty("--translation-inset", `${height / 2}px`);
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
    chapterOutline:
      loadedOutline === outline.current ? loadedOutline : undefined,
    setLoadedOutline,
    parsedPages,
    nativeLocation,
    chapterPage,
    setChapterPage,
    recordReading,
    blockLocation,
    publishLocation,
    publishReading,
  };
}
