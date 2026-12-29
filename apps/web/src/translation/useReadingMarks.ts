import { useLayoutEffect, useRef, useId, type RefObject } from "react";
import type {
  Annotation,
  PDFBlock,
  ReaderEvents,
  SearchResult,
} from "@neoread/core";
import { ReadingMarkIndex, type MarkData } from "./reading-mark-index";
import { readingHighlights } from "./reading-highlights";
import { readingNotes } from "./reading-notes";
import { installAnnotationPointer } from "./annotation-pointer";
import { observeReadingText } from "./reading-mutations";
const noResults: SearchResult[] = [];
export function useReadingMarks(
  root: RefObject<HTMLDivElement | null>,
  blocks: PDFBlock[],
  store: MarkData["store"],
  annotations: Annotation[],
  mode: string,
  events: ReaderEvents,
  rowNodes: RefObject<Map<string, HTMLElement>>,
  searchQuery = "",
  searchResults: SearchResult[] = noResults,
) {
  const prefix = `neoread-reading-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;

  const data = {
    blocks,
    store,
    version: store.version,
    annotations,
    events,
    searchQuery,
    searchResults,
  };
  const latest = useRef<MarkData>(data);
  const repaint = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    latest.current = data;
  });
  useLayoutEffect(() => {
    const host = root.current;
    if (!host || typeof Highlight === "undefined" || !CSS.highlights) return;
    const pane = host.querySelector<HTMLElement>(".translation-document");
    const index = new ReadingMarkIndex(host, rowNodes.current);
    const highlights = readingHighlights(host, prefix, index);
    const pointer = installAnnotationPointer(host, index, latest);
    const notes = readingNotes(host, pane);
    let frame = 0,
      dirty = false;
    function commit() {
      frame = 0;
      if (dirty) {
        dirty = false;
        highlights.paint(latest.current);
        notes.update(index.marks, index.noted);
      }
      notes.layout();
      pointer.refresh();
    }
    function layout() {
      if (!frame) frame = requestAnimationFrame(commit);
    }
    function invalidate() {
      dirty = true;
      layout();
    }
    const observer = observeReadingText(host, index, invalidate);
    const resize = new ResizeObserver(layout);
    resize.observe(host);
    if (pane) resize.observe(pane);
    const viewer = host.querySelector(".pdfViewer");
    if (viewer) resize.observe(viewer);
    repaint.current = invalidate;
    invalidate();
    return () => {
      repaint.current = undefined;
      observer.disconnect();
      resize.disconnect();
      cancelAnimationFrame(frame);
      pointer.destroy();
      notes.destroy();
      highlights.destroy();
    };
  }, [root, rowNodes, mode, prefix]);
  useLayoutEffect(() => {
    repaint.current?.();
  }, [blocks, store, store.version, annotations, searchQuery, searchResults]);
}
