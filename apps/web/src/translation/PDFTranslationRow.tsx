import { blockAsset } from "../block-content";
import {
  memo,
  useCallback,
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

import type {
  PDFBlock,
  ReaderAnnotationTarget,
  TranslationBlock,
} from "@neoread/core";

import { TranslationText } from "./TranslationText";
import { type BlockPolicy } from "./blocks/presentation";

import { FigureNoteMarker } from "./FigureNoteMarker";

type PDFRowEvents = {
  register: (id: string, node: HTMLElement | null) => void;
  citation: (blockId: string, label: string) => void;
  retry: (blockId: string) => void;
  convertAsset: (blockId: string) => void;
  figureHover: (target: ReaderAnnotationTarget | null) => void;
  figureSelect: (target: ReaderAnnotationTarget) => void;
  click: (event: ReactMouseEvent<HTMLElement>, block: PDFBlock) => void;
  keyDown: (event: ReactKeyboardEvent<HTMLElement>, block: PDFBlock) => void;
  pointer: (event: ReactPointerEvent<HTMLElement>, blockId: string) => void;
  leave: (event: { relatedTarget: EventTarget | null }) => void;
};

/**
 * One translated paragraph. Memoized so hover, focus and streamed translations
 * re-render only the paragraphs they change, not the whole document.
 */
export const PDFTranslationRow = memo(function PDFTranslationRow({
  block,
  translation,
  policy,
  focused,
  searchHit,
  annotated,
  figureNotes,
  formulaNumber,
  documentId,
  renderImage,
  onPreview,
  pageRatio,
  imageTheme,
  events,
}: {
  block: PDFBlock;
  translation?: TranslationBlock;
  policy: BlockPolicy;
  focused: boolean;
  searchHit: boolean;
  annotated: boolean;
  /** Space-separated IDs of the notes on this image block. */
  figureNotes?: string;
  formulaNumber?: string;
  documentId: string;
  pageRatio?: number;
  renderImage: ComponentProps<typeof TranslationText>["renderImage"];
  onPreview?: ComponentProps<typeof TranslationText>["onPreview"];
  imageTheme: string;
  events: PDFRowEvents;
}) {
  const register = useCallback(
    (node: HTMLElement | null) => events.register(block.id, node),
    [events, block.id],
  );
  const retry = useCallback(() => events.retry(block.id), [events, block.id]);
  const convertAsset = useCallback(
    () => events.convertAsset(block.id),
    [events, block.id],
  );
  const { reflow } = policy;
  return (
    <section
      ref={register}
      data-reader-row={block.id}
      data-reflow-block={reflow ? block.id : undefined}
      data-block-kind={blockAsset(block) ? "image" : "text"}
      data-label={block.label}
      data-focused={focused || undefined}
      data-search-hit={searchHit || undefined}
      className={annotated ? "translation-annotated" : ""}
      aria-current={focused || undefined}
      tabIndex={reflow ? undefined : 0}
      onClick={reflow ? undefined : (event) => events.click(event, block)}
      onKeyDown={reflow ? undefined : (event) => events.keyDown(event, block)}
      onPointerEnter={
        reflow ? undefined : (event) => events.pointer(event, block.id)
      }
      onPointerMove={
        reflow ? undefined : (event) => events.pointer(event, block.id)
      }
      onPointerLeave={reflow ? undefined : events.leave}
    >
      <div className="translation-body">
        <TranslationText
          block={block}
          onCitation={events.citation}
          formulaNumber={formulaNumber}
          translation={translation}
          documentId={documentId}
          renderImage={renderImage}
          onPreview={onPreview}
          pageRatio={pageRatio}
          imageTheme={imageTheme}
          retry={retry}
          convertAsset={convertAsset}
          policy={policy}
          inlineTools={false}
        />
      </div>
      {annotated && (
        <span
          className="translation-note-indicator"
          title="此段有批注"
          aria-label="此段有批注"
        />
      )}
      {figureNotes && (
        <FigureNoteMarker
          ids={figureNotes}
          events={{ hover: events.figureHover, select: events.figureSelect }}
        />
      )}
    </section>
  );
});
