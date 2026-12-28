import { toast } from "sonner";
import { isReaderScrolling } from "../readers/reader-scroll";
import {
  useEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

import type {
  Document as ReaderDocument,
  PDFBlock,
  ReaderAdapter,
  ReaderAnnotationTarget,
  ReaderEvents,
  ReaderTheme,
} from "@neoread/core";

import { reflowBlockText, restoredSource } from "./reflow";

import { copyText } from "../chat/clipboard";
import { ReflowBlockOverlay } from "../readers/reflow-block-focus";

import {
  movesOntoToolbar,
  TranslationHover,
  translationBlockAction,
} from "./translation-block-actions";
import { referenceTarget } from "./blocks/References";
import { paragraphTools } from "./paragraph-tools";
import {
  resolveBlockPresentation,
  type BlockPolicy,
} from "./blocks/presentation";
import type { BlockTool } from "../BlockActions";
import { useStableHandlers } from "./useStableHandlers";

import type { useReadingSession } from "./useReadingSession";
import type { useTranslationContent } from "./useTranslationContent";
import type { useReadingAdapter } from "./useReadingAdapter";
import type { useReadingSync } from "./useReadingSync";
export function useParagraphTools({
  readingSession,
  translationContent,
  readingAdapter,
  readingSync,
  engine,
  mode,
  doc,
  policy,
  events,
  theme,
}: {
  readingSession: ReturnType<typeof useReadingSession>;
  translationContent: ReturnType<typeof useTranslationContent>;
  readingAdapter: ReturnType<typeof useReadingAdapter>;
  readingSync: ReturnType<typeof useReadingSync>;
  engine: ReaderAdapter | undefined;
  mode: "source" | "parallel" | "translation";
  doc: ReaderDocument;
  policy: BlockPolicy;
  events: ReaderEvents;
  theme: ReaderTheme;
}) {
  const { pane, state, rowNodes, pressedBlock, deferredFocus, selecting } =
    readingSession;
  const { reflow } = policy;
  const { translations, translate } = translationContent;
  const { visitCitation } = readingAdapter;
  const { focusTranslation } = readingSync;
  const hoverOwner = useRef<"source" | "translation" | undefined>(undefined);
  const paragraphHover = useRef<TranslationHover<PDFBlock> | undefined>(
    undefined,
  );
  const hover = (origin: "source" | "translation", blockId?: string) => {
    if (reflow) return;
    if (!blockId && hoverOwner.current !== origin) return;
    hoverOwner.current = blockId ? origin : undefined;
    engine?.hoverBlock?.(
      mode === "parallel" && origin === "translation"
        ? (blockId ?? null)
        : null,
    );
    // Source hovers mark the counterpart; only the translation side gets this
    // pane's toolbar, the source shows its own.
    paragraphHover.current?.set(
      blockId ? rowNodes.current.get(blockId) : undefined,
      blockId && origin === "translation"
        ? state.current.blockById.get(blockId)
        : undefined,
    );
  };
  // Converting and retranslating live in the paragraph's hover capsule.
  const { paragraphToolsFor, presentationFor } = useStableHandlers({
    presentationFor(block: PDFBlock) {
      const translation = translationContent.byId.get(block.id);
      return {
        translation,
        view: resolveBlockPresentation(block, translation, policy),
      };
    },
    paragraphToolsFor(block: PDFBlock): BlockTool[] {
      return paragraphTools(presentationFor(block).view, {
        retry: () => rowEvents.retry(block.id),
        convertAsset: () => rowEvents.convertAsset(block.id),
      });
    },
  });
  const overlay = useRef<ReflowBlockOverlay<PDFBlock> | undefined>(undefined);
  useEffect(() => {
    const host = pane.current;
    if (!reflow || !host) return;
    const value: ReflowBlockOverlay<PDFBlock> =
      new ReflowBlockOverlay<PDFBlock>(
        host,
        () => {},
        (id) => {
          if (state.current.theme.blockFocus !== false) void value.focus(id);
        },
        () => state.current.blocks,
        (block, action) => {
          if (action === "copy" && !block.image) {
            const { translation, view } = presentationFor(block);
            void copyText(
              view.target
                ? reflowBlockText(block.text, translation)
                : view.source
                  ? restoredSource(view.source, translation)
                  : block.text,
            );
            return;
          }
          state.current.events.blockAction?.(block, action);
        },
        paragraphToolsFor,
      );
    overlay.current = value;
    return () => {
      overlay.current = undefined;
      // Its action buttons are a React root; unmount it outside this commit.
      queueMicrotask(() => value.destroy());
    };
  }, [reflow, doc.id]);
  useEffect(() => {
    if (reflow) return;
    const value = new TranslationHover<PDFBlock>(
      (block, action) => {
        const { view, translation } = presentationFor(block);
        translationBlockAction(
          block,
          action,
          view.target ? translation : undefined,
          (b, a, translation) =>
            state.current.events.blockAction?.(b, a, translation),
        );
      },
      () => rowEvents.leave(),
      paragraphToolsFor,
    );
    paragraphHover.current = value;
    return () => {
      paragraphHover.current = undefined;
      value.destroy();
    };
  }, [reflow, doc.id]);
  useEffect(() => {
    paragraphHover.current?.refresh();
    overlay.current?.refresh();
  }, [translations, policy]);
  // Rows are memoized; their handlers must keep one identity across renders.
  const rowEvents = useStableHandlers({
    register: (id: string, node: HTMLElement | null) => {
      if (node) rowNodes.current.set(id, node);
      else rowNodes.current.delete(id);
    },
    citation: (blockId: string, label: string) => {
      const target = referenceTarget(
        pane.current,
        label,
        state.current.blockById,
      );
      if (target) {
        // Keep PDF link annotations authoritative when the source is visible.
        target.entry.animate?.(
          [
            { backgroundColor: "var(--primary-10)" },
            { backgroundColor: "var(--primary-10)" },
          ],
          2500,
        );
        if (reflow || mode === "translation") {
          const adapter = readingSession.facade.current;
          if (adapter) events.internalLink?.(adapter.getLocation());
          void readingSync
            .go(target.location)
            .catch((error) => toast.error(error.message));
          return;
        }
      }
      void visitCitation(blockId, label);
    },
    retry: (blockId: string) => void translate(blockId),
    convertAsset: (blockId: string) => void translate(blockId, true),
    figureHover: (target: ReaderAnnotationTarget | null) =>
      events.annotationHover?.(target),
    figureSelect: (target: ReaderAnnotationTarget) =>
      events.annotation?.(target),
    click: (event: ReactMouseEvent<HTMLElement>, block: PDFBlock) => {
      const pressed = pressedBlock.current;
      pressedBlock.current = undefined;
      if (
        (event.target as Element).closest(
          "a, button, input, textarea, select, [role=button], [contenteditable=true]",
        ) ||
        window.getSelection()?.toString().trim() ||
        (event.detail > 0 &&
          (!pressed ||
            pressed.id !== block.id ||
            Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) >
              5))
      )
        return;
      if (theme.blockFocus !== false)
        deferredFocus.schedule(event.detail, () => {
          if (!window.getSelection()?.toString().trim())
            focusTranslation(block);
        });
    },
    keyDown: (event: ReactKeyboardEvent<HTMLElement>, block: PDFBlock) => {
      if (
        event.target === event.currentTarget &&
        (event.key === "Enter" || event.key === " ")
      ) {
        event.preventDefault();
        focusTranslation(block);
      }
    },
    pointer: (event: ReactPointerEvent<HTMLElement>, blockId: string) => {
      if (
        !event.buttons &&
        !selecting.current &&
        pane.current &&
        !isReaderScrolling(pane.current)
      )
        hover("translation", blockId);
    },
    leave: (event?: { relatedTarget: EventTarget | null }) => {
      if (event && movesOntoToolbar(event)) return;
      const clear = () => hover("translation");
      if (paragraphHover.current) paragraphHover.current.deferLeave(clear);
      else clear();
    },
  });
  return { hoverOwner, paragraphHover, hover, overlay, rowEvents };
}
