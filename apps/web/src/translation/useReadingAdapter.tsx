import { figureTarget } from "../readers/figure-references";

import { useEffect, useRef } from "react";

import type {
  DocumentLocation,
  PDFBlock,
  ReaderAdapter,
  ReaderEvents,
  ReaderSelection,
  TOCItem,
} from "@neoread/core";

import { toast } from "sonner";

import { flashReflowReference } from "./reflow-reference";

import { installCitationHover } from "../readers/citation-hover";
import { numberedReference } from "../readers/pdf-citations";

import { searchPDFBlocks } from "./pdf-search";

import type { Dispatch, SetStateAction } from "react";
import type { useReadingSync } from "./useReadingSync";
import type { useReadingSession } from "./useReadingSession";
import type { useReadingPosition } from "./useReadingPosition";
export function useReadingAdapter({
  readingSync,
  readingSession,
  readingPosition,
  engine,
  blocks,
  mode,
  events,
  setEngine,
  onReady,
}: {
  readingSync: ReturnType<typeof useReadingSync>;
  readingSession: ReturnType<typeof useReadingSession>;
  readingPosition: ReturnType<typeof useReadingPosition>;
  engine: ReaderAdapter | undefined;
  blocks: PDFBlock[];
  mode: "source" | "parallel" | "translation";
  events: ReaderEvents;
  setEngine: Dispatch<SetStateAction<ReaderAdapter | undefined>>;
  onReady: (adapter: ReaderAdapter, toc: TOCItem[]) => void;
}) {
  const { locationBlock, go, focus, startJump, focusBlock } = readingSync;
  const { pane, root, facade, outline, state, reading, targetNode, selection } =
    readingSession;
  const { blockLocation } = readingPosition; // Keep the public adapter usable by TOC, notes and page navigation in all modes.
  // The PDF engine is hidden while reflowed; mark the visible source text.
  const flash = (location: DocumentLocation, text: string) => {
    const block = location.type === "pdf" && locationBlock(location);
    if (block && pane.current)
      flashReflowReference(pane.current, block.id, location.quote || text);
  };
  const actions = useRef({ go, focus, flash, startJump });
  actions.current = { go, focus, flash, startJump };
  useEffect(() => {
    if (!root.current || !engine) return;
    return installCitationHover(
      root.current,
      async (blockId, label) => {
        if (label.startsWith("figure:")) {
          const block = figureTarget(blocks, label.slice(7));
          return block
            ? {
                type: "pdf" as const,
                page: block.page,
                x: block.bounds.x,
                y: block.bounds.y,
              }
            : undefined;
        }
        return (
          (await engine.resolveCitation?.(blockId, label)) ??
          numberedReference(blocks, label)
        );
      },
      async (location, anchor) => {
        await engine.previewCitation?.(location, anchor);
      },
      () => engine.hideCitationPreview?.(),
    );
  }, [engine, blocks, mode]);
  // Reflowed paragraphs share one paragraph box: hover outline, copy and
  // ask-AI actions, and an optional click-to-focus movement.
  const visitCitation = async (blockId: string, label: string) => {
    try {
      if (label.startsWith("figure:")) {
        const block = figureTarget(blocks, label.slice(7));
        if (!block) throw new Error(`未找到图 ${label.slice(7)} 的位置`);
        if (facade.current) events.internalLink?.(facade.current.getLocation());
        focusBlock(block, "translation");
        return;
      }
      const target =
        (await engine?.resolveCitation?.(blockId, label)) ??
        numberedReference(blocks, label);
      if (!target) throw new Error(`未找到参考论文 [${label}] 的位置`);
      if (facade.current) events.internalLink?.(facade.current.getLocation());
      await go(target);
    } catch (e) {
      toast.error((e as Error).message);
    }
  };
  const ready = (adapter: ReaderAdapter, toc: TOCItem[]) => {
    outline.current = toc;
    setEngine(adapter);
    facade.current = new Proxy(adapter, {
      get(target, key) {
        if (key === "prepareAnnotation")
          return async (value: ReaderSelection) => {
            if (value.location.type !== "pdf") return value;
            // Keep navigation metadata, but never persist a cross-side mark.
            const { sentenceLink: _, ...location } = value.location;
            return { ...value, location };
          };
        if (key === "goTo")
          return (l: DocumentLocation) => actions.current.go(l);
        if (key === "flashReference" && state.current.reflow)
          return (l: DocumentLocation, text: string) =>
            actions.current.flash(l, text);
        if (key === "search")
          return async (query: string) => {
            const current = state.current;
            if (!current.blocks.length) return target.search(query);
            const found = searchPDFBlocks(
              query,
              current.blocks,
              current.translations,
            );
            const parsedPages = new Set(
              current.blocks.map((block) => block.page),
            );
            if (
              parsedPages.size >= (target.getPageCount?.() ?? parsedPages.size)
            )
              return found;
            const unparsed = (await target.search(query)).filter(
              (result) =>
                result.location.type === "pdf" &&
                !parsedPages.has(result.location.page),
            );
            return [...found, ...unparsed].slice(0, 100);
          };
        if (key === "focusLocation")
          return (l: DocumentLocation) => actions.current.focus(l);
        if (key === "jumpToAnnotation")
          return (l: DocumentLocation) => actions.current.go(l, true);
        if (key === "next" || key === "previous")
          return () => {
            if (!state.current.blocks.length) {
              if (state.current.reflow) return Promise.resolve();
              actions.current.startJump();
              return target[key]();
            }
            const block = state.current.blocks.find(
              (b) => b.id === reading.current?.blockId,
            );
            const current =
              block?.page ??
              (state.current.reflow
                ? 1
                : (target.getLocation() as { page: number }).page);
            return actions.current.go({
              type: "pdf",
              page: Math.max(1, current + (key === "next" ? 1 : -1)),
            });
          };
        if (
          key === "getLocation" &&
          (state.current.mode === "translation" || state.current.reflow)
        )
          return () => {
            const block = state.current.blocks.find(
              (b) => b.id === reading.current?.blockId,
            );
            return block
              ? blockLocation(block, reading.current?.fraction)
              : state.current.reflow
                ? { type: "pdf", page: 1 }
                : target.getLocation();
          };
        if (
          key === "isNear" &&
          (state.current.mode === "translation" || state.current.reflow)
        )
          return (location: DocumentLocation) => {
            const block = locationBlock(location),
              host = pane.current;
            const node = block && targetNode(block.id);
            if (!block || !host || !node || location.type !== "pdf")
              return false;
            const rect = node.getBoundingClientRect(),
              view = host.getBoundingClientRect();
            const fraction = Math.max(
              0,
              Math.min(
                1,
                ((location.y ?? block.bounds.y) - block.bounds.y) /
                  (block.bounds.height || 1),
              ),
            );
            return (
              Math.abs(
                rect.top + rect.height * fraction - view.top - view.height / 2,
              ) <
              view.height / 4
            );
          };
        if (key === "clearSelection")
          return () => {
            window.getSelection()?.removeAllRanges();
            selection.current = null;
            void target.focusSentences?.("", []);
            state.current.events.selection(null);
            target.clearSelection();
          };
        if (key === "getSelection")
          return () => selection.current ?? target.getSelection();
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    onReady(facade.current, toc);
  };
  return { visitCitation, ready };
}
