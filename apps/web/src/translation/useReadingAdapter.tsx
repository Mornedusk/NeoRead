import { flushSync } from "react-dom";
import { referenceBlock } from "../readers/pdf-blocks";
import { figureTarget } from "../readers/figure-references";

import { useEffect } from "react";
import type { NavigationToken } from "../readers/navigation-token";
import { useStableHandlers } from "./useStableHandlers";

import type {
  DocumentLocation,
  PDFBlock,
  ReaderAdapter,
  ReaderEvents,
  TOCItem,
} from "@neoread/core";

import { toast } from "sonner";

import { flashReflowReference } from "./reflow-reference";

import { installCitationHover } from "../readers/citation-hover";
import {
  numberedReference,
  referenceCandidates,
} from "../readers/pdf-citations";
import { referenceTarget } from "./blocks/References";

import { searchPDFBlocks } from "./pdf-search";

import type { Dispatch, SetStateAction } from "react";
import type { useReadingSync } from "./useReadingSync";
import type { useReadingSession } from "./useReadingSession";
import type { useReadingPosition } from "./useReadingPosition";
type PaneCommands = Pick<
  ReaderAdapter,
  | "getLocation"
  | "isNear"
  | "goTo"
  | "jumpToAnnotation"
  | "next"
  | "previous"
  | "focusLocation"
  | "focusBlock"
  | "focusReference"
  | "flashReference"
  | "focusSentences"
  | "focusPassages"
  | "cancelBlockFocus"
  | "getSelection"
  | "clearSelection"
  | "prepareAnnotation"
  | "search"
>;

// These commands always address the PDF, including when its pane is hidden.
function sourceCommands(
  pdf: ReaderAdapter,
): Omit<ReaderAdapter, keyof PaneCommands> {
  return {
    open: pdf.open.bind(pdf),
    getTOC: pdf.getTOC.bind(pdf),
    getPageCount: pdf.getPageCount?.bind(pdf),
    highlight: pdf.highlight.bind(pdf),
    setTheme: pdf.setTheme.bind(pdf),
    preferTheme: pdf.preferTheme?.bind(pdf),
    getContext: pdf.getContext.bind(pdf),
    setBlocks: pdf.setBlocks?.bind(pdf),
    setSearchBlocks: pdf.setSearchBlocks?.bind(pdf),
    hoverBlock: pdf.hoverBlock?.bind(pdf),
    pageAspectRatio: pdf.pageAspectRatio?.bind(pdf),
    renderBlockImage: pdf.renderBlockImage?.bind(pdf),
    followBlock: pdf.followBlock?.bind(pdf),
    previewCitation: pdf.previewCitation?.bind(pdf),
    hideCitationPreview: pdf.hideCitationPreview?.bind(pdf),
    resolveCitation: pdf.resolveCitation?.bind(pdf),
    sentenceRanges: pdf.sentenceRanges?.bind(pdf),
    matchSentences: pdf.matchSentences?.bind(pdf),
    captureSourceZoom: pdf.captureSourceZoom?.bind(pdf),
    restoreSourceZoom: pdf.restoreSourceZoom?.bind(pdf),
    discardSourceZoom: pdf.discardSourceZoom?.bind(pdf),
    refreshBlockTools: pdf.refreshBlockTools?.bind(pdf),
    destroy: pdf.destroy.bind(pdf),
  };
}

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
  onOutlineChange,
}: {
  readingSync: ReturnType<typeof useReadingSync>;
  readingSession: ReturnType<typeof useReadingSession>;
  readingPosition: ReturnType<typeof useReadingPosition>;
  engine: ReaderAdapter | undefined;
  blocks: PDFBlock[];
  mode: "source" | "parallel" | "translation";
  events: ReaderEvents;
  setEngine: Dispatch<SetStateAction<ReaderAdapter | undefined>>;
  onReady: (adapter: ReaderAdapter) => void;
  onOutlineChange: (items: TOCItem[]) => void;
}) {
  const { locationBlock, go, focus, runJump, move, centerBlock, input } =
    readingSync;
  const { pane, root, facade, outline, state, reading, targetNode, selection } =
    readingSession;
  const { blockLocation } = readingPosition;
  // The PDF engine is hidden while reflowed; mark the visible source text.
  const flash = (location: DocumentLocation, text: string) => {
    const block = location.type === "pdf" && locationBlock(location);
    if (block && pane.current)
      flashReflowReference(pane.current, block.id, location.quote || text);
  };
  const actions = useStableHandlers({
    go,
    focus,
    flash,
    runJump,
    move,
    centerBlock,
    input,
    locationBlock,
    readablePage: readingSync.readablePage,
  });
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
  const visitCitation = (blockId: string, label: string) =>
    runJump(async (jump) => {
      if (label.startsWith("figure:")) {
        const block = figureTarget(blocks, label.slice(7));
        if (!block) throw new Error(`未找到图 ${label.slice(7)} 的位置`);
        if (facade.current) events.internalLink?.(facade.current.getLocation());
        await centerBlock(jump, block, "translation");
        return;
      }
      const candidates = referenceCandidates(blocks, label);
      const unique = candidates.length === 1 ? candidates[0] : undefined;
      const resolved =
        unique && (state.current.reflow || mode === "translation")
          ? undefined
          : await engine?.resolveCitation?.(blockId, label);
      if (jump.token.cancelled) return;
      // A native link wins. Only measure an entry after its enclosing block
      // has been resolved globally, including duplicate numbers across chapters.
      const linked = resolved && locationBlock(resolved);
      const candidate = resolved
        ? candidates.find((c) => c.block.id === linked?.id)
        : unique;
      if (pane.current && candidate && !targetNode(candidate.block.id)) {
        flushSync(() => readingSession.setFocusedBlock(candidate.block.id));
      }
      const reference =
        candidate &&
        referenceTarget(targetNode(candidate.block.id), label, candidate.block);
      const target = reference?.location ?? resolved ?? candidate?.location;
      if (!target) throw new Error(`未找到参考论文 [${label}] 的位置`);
      if (facade.current) events.internalLink?.(facade.current.getLocation());
      await move(jump, target, { sourceLocation: resolved });
      if (jump.token.cancelled) return;
      reference?.entry.animate?.(
        [
          { backgroundColor: "var(--primary-10)" },
          { backgroundColor: "var(--primary-10)" },
        ],
        2500,
      );
    }, "translation").catch((e) => toast.error(e.message));

  const outlineChange = (items: TOCItem[]) => {
    outline.current = items;
    readingPosition.setLoadedOutline(items);
    onOutlineChange(items);
  };
  const ready = (target: ReaderAdapter) => {
    readingPosition.setLoadedOutline(undefined);
    setEngine(target);
    const textPane = () =>
      state.current.mode === "translation" || state.current.reflow;
    const origin = (): "translation" | "source" =>
      textPane() ? "translation" : "source";
    const currentBlock = () =>
      state.current.blockById.get(reading.current?.blockId ?? "");
    const turn = (delta: 1 | -1) =>
      actions.runJump(async (jump) => {
        if (!state.current.blocks.length) {
          if (!state.current.reflow)
            await (delta === 1 ? jump.source?.next() : jump.source?.previous());
          return;
        }
        const page =
          (!textPane()
            ? readingPosition.nativeLocation.current?.page
            : undefined) ??
          currentBlock()?.page ??
          (state.current.reflow ? 1 : target.getLocation().page);
        const next = textPane()
          ? actions.readablePage(page, delta)
          : Math.max(1, page + delta);
        if (next !== undefined)
          await actions.move(jump, { type: "pdf", page: next });
      });
    // Chat calls flashReference separately after awaiting the visit. Associate
    // that continuation with its original command, even if another jump won.
    const references = new WeakMap<DocumentLocation, NavigationToken>();
    const commands: PaneCommands = {
      goTo: (location) => actions.go(location),
      focusLocation: actions.focus,
      jumpToAnnotation: (location) => actions.go(location, true),
      next: () => turn(1),
      previous: () => turn(-1),
      focusBlock: (id) =>
        actions.runJump(async (jump) => {
          const block = state.current.blockById.get(id);
          if (block) await actions.centerBlock(jump, block, origin());
        }),
      async focusReference(location, text) {
        await actions.runJump(async (jump) => {
          references.set(location, jump.token);
          const block = referenceBlock(state.current.blocks, location, text);
          if (block) await actions.centerBlock(jump, block, origin());
          else await actions.move(jump, location);
        });
        // The fallback is part of this command. A cancelled focus must never
        // trigger a second, uncancellable goTo in the workspace.
        return true;
      },
      flashReference(location, text) {
        if (references.get(location)?.cancelled) return;
        if (state.current.reflow) actions.flash(location, text);
        else target.flashReference?.(location, text);
      },
      focusSentences:
        target.focusSentences &&
        ((id, sources, scroll) =>
          scroll
            ? actions.runJump(async ({ source }) => {
                await source?.focusSentences?.(id, sources, true);
              })
            : target.focusSentences!(id, sources, scroll)),
      focusPassages:
        target.focusPassages &&
        ((passages, scroll) =>
          scroll
            ? actions.runJump(async ({ source }) => {
                await source?.focusPassages?.(passages, true);
              })
            : target.focusPassages!(passages, scroll)),
      cancelBlockFocus() {
        actions.input(readingSession.side.current, true);
        target.cancelBlockFocus?.();
      },
      getLocation() {
        if (!textPane()) return target.getLocation();
        const block = currentBlock();
        return block
          ? blockLocation(block, reading.current?.fraction)
          : target.getLocation();
      },
      isNear(location) {
        if (!textPane()) return target.isNear?.(location) ?? false;
        const block = actions.locationBlock(location),
          host = pane.current;
        const node = block && targetNode(block.id);
        if (!block || !host || !node || location.type !== "pdf") return false;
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
      },
      async search(query) {
        const current = state.current;
        if (!current.blocks.length) return target.search(query);
        const found = searchPDFBlocks(
          query,
          current.blocks,
          current.translations,
        );
        const parsedPages = new Set(current.blocks.map((block) => block.page));
        if (parsedPages.size >= (target.getPageCount?.() ?? parsedPages.size))
          return found;
        const unparsed = (await target.search(query)).filter(
          (result) =>
            result.location.type === "pdf" &&
            !parsedPages.has(result.location.page),
        );
        return [...found, ...unparsed].slice(0, 100);
      },
      async prepareAnnotation(value) {
        // Keep navigation metadata, but never persist a cross-side mark.
        const { sentenceLink: _, ...location } = value.location;
        return { ...value, location };
      },
      clearSelection() {
        window.getSelection()?.removeAllRanges();
        selection.current = null;
        void target.focusSentences?.("", []);
        state.current.events.selection(null);
        target.clearSelection();
      },
      getSelection: () => selection.current ?? target.getSelection(),
    };
    facade.current = { ...sourceCommands(target), ...commands };
    onReady(facade.current);
  };
  return { visitCitation, ready, outlineChange };
}
