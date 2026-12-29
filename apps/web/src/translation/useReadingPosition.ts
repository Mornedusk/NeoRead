import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "@neoread/api";
import { useReadingFocus } from "../workspace/useReadingFocus";

import type {
  Document as ReaderDocument,
  DocumentLocation,
  PDFBlock,
  PDFReadingAnchor,
  ReaderAdapter,
} from "@neoread/core";

import type { useReadingSession } from "./useReadingSession";

type PendingLocation = {
  documentId: string;
  location: DocumentLocation;
  defaultFraction: number;
  empty?: boolean;
};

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

  // Parsing follows the requested page. Only a settled location is published
  // to the workspace for persistence.
  const focusTarget = useMemo(() => ({ current: doc.progress }), [doc.id]);
  const lease = useReadingFocus(active ? doc.id : "", focusTarget);
  const focusLocation = (location: DocumentLocation) => {
    focusTarget.current = location;
    lease(location.page);
  };
  const [request, setRequest] = useState<PendingLocation>();
  const waiting = request?.documentId === doc.id ? request : undefined;
  const waitForPage = (location: DocumentLocation, defaultFraction = 0) => {
    readingSession.pendingRestore.current = true;
    readingSession.reflowRestored.current = false;
    focusLocation(location);
    setRequest({ documentId: doc.id, location, defaultFraction });
  };
  const cancelWait = () => setRequest(undefined);
  const blocks = state.current.blocks;
  const { parsedPages, lastPage } = useMemo(() => {
    const parsedPages = new Set<number>();
    let lastPage = 1;
    for (const { page } of blocks) {
      parsedPages.add(page);
      lastPage = Math.max(lastPage, page);
    }
    return { parsedPages, lastPage };
  }, [blocks]);
  const isParsed = (page: number) =>
    parsedPages.has(page) ||
    (waiting?.empty === true && waiting.location.page === page) ||
    (!doc.byChapter &&
      !!blocks.length &&
      state.current.processing?.phase === "ready");
  useEffect(() => {
    if (!active || !waiting || !doc.byChapter) return;
    const page = waiting.location.page;
    if (isParsed(page)) return;
    // /blocks omits completely blank pages. Check just this page's coverage,
    // then verify against a snapshot taken *after* parsing was confirmed:
    // the workspace may still be displaying an older batch.
    const controller = new AbortController();
    const { signal } = controller;
    void (async () => {
      const status = await api.chapterTranslationStatus(
        doc.id,
        { fromPage: page, toPage: page },
        signal,
      );
      if (signal.aborted || status.unparsed !== 0 || status.total !== 0) return;
      const snapshot = await api.blocks(doc.id, signal);
      if (!signal.aborted && !snapshot.some((block) => block.page === page))
        setRequest((current) =>
          current === waiting ? { ...waiting, empty: true } : current,
        );
    })().catch(() => {
      // Keep the destination until the next layout batch. The API logs failures.
    });
    return () => controller.abort();
  }, [active, waiting, doc.id, doc.byChapter, parsedPages]);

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
  const publishLocation = (location: DocumentLocation) => {
    focusLocation(location);
    state.current.events.location(
      location,
      location.page / (engine?.getPageCount?.() || lastPage),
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
    isParsed,
    lastPage,
    focusLocation,
    waiting,
    waitForPage,
    cancelWait,
    nativeLocation,
    chapterPage,
    setChapterPage,
    recordReading,
    blockLocation,
    publishLocation,
    publishReading,
  };
}
