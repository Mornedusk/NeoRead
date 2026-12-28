import { useLayoutEffect, useRef, useId, type RefObject } from "react";
import type {
  Annotation,
  PDFBlock,
  ReaderAdapter,
  ReaderEvents,
  SearchResult,
  TranslationBlock,
} from "@neoread/core";
import { SentenceIndex, type MarkData } from "./sentence-index";
import { sentenceHighlights } from "./sentence-highlights";
import { sentenceNotes } from "./sentence-notes";
import { installSentencePointer } from "./sentence-pointer";
import { observeSentenceText } from "./sentence-mutations";
const noResults: SearchResult[] = [];
/** Saved marks stay on their origin side; hover may still link sentences. */
export function useSentenceMarks(
  root: RefObject<HTMLDivElement | null>,
  engine: ReaderAdapter | undefined,
  blocks: PDFBlock[],
  translations: TranslationBlock[],
  annotations: Annotation[],
  linked: boolean,
  mode: string,
  events: ReaderEvents,
  rowNodes: RefObject<Map<string, HTMLElement>>,
  searchQuery = "",
  searchResults: SearchResult[] = noResults,
  store?: MarkData["store"],
) {
  const prefix = `neoread-sentences-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;

  const data = {
    blocks,
    translations,
    store,
    version: store?.version,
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
    if (!host || !engine || typeof Highlight === "undefined" || !CSS.highlights)
      return;
    const pane = host.querySelector<HTMLElement>(".translation-document");
    const index = new SentenceIndex(host, engine, rowNodes.current);
    const highlights = sentenceHighlights(host, prefix, index);
    const pointer = installSentencePointer(host, index, latest, linked);
    const notes = sentenceNotes(host, pane);
    let frame = 0,
      dirty = false;
    function commit() {
      frame = 0;
      if (dirty) {
        dirty = false;
        highlights.paint(latest.current);
        notes.update(index.marks, latest.current.annotations);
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
    const observer = observeSentenceText(host, index, invalidate);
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
      index.destroy();
    };
  }, [root, engine, rowNodes, linked, mode, prefix]);
  useLayoutEffect(() => {
    repaint.current?.();
  }, [
    blocks,
    translations,
    store?.version,
    annotations,
    searchQuery,
    searchResults,
  ]);
}
