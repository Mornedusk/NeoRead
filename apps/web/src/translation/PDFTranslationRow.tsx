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

import {
  ReflowSource,
  showsOriginal,
  TranslationText,
} from "./TranslationText";

import { FigureNoteMarker } from "./FigureNoteMarker";

type PDFRowEvents = {
  register: (id: string, node: HTMLElement | null) => void;
  citation: (blockId: string, label: string) => void;
  retry: (blockId: string) => void;
  convertTable: (blockId: string) => void;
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
  reflow,
  showTranslation,
  focused,
  searchHit,
  annotated,
  figureNotes,
  formulaNumber,
  documentId,
  renderImage,
  imageTheme,
  paused,
  formulaOriginal,
  tableOriginal,
  events,
}: {
  block: PDFBlock;
  translation?: TranslationBlock;
  reflow: boolean;
  showTranslation: boolean;
  focused: boolean;
  searchHit: boolean;
  annotated: boolean;
  /** Space-separated IDs of the notes on this image block. */
  figureNotes?: string;
  formulaNumber?: string;
  documentId: string;
  renderImage: ComponentProps<typeof TranslationText>["renderImage"];
  imageTheme: string;
  paused: boolean;
  formulaOriginal: boolean;
  tableOriginal: boolean;
  events: PDFRowEvents;
}) {
  const register = useCallback(
    (node: HTMLElement | null) => events.register(block.id, node),
    [events, block.id],
  );
  const retry = useCallback(() => events.retry(block.id), [events, block.id]);
  const convertTable = useCallback(
    () => events.convertTable(block.id),
    [events, block.id],
  );
  const text = (
    <TranslationText
      block={block}
      onCitation={events.citation}
      formulaNumber={formulaNumber}
      translation={translation}
      documentId={documentId}
      renderImage={renderImage}
      imageTheme={imageTheme}
      retry={retry}
      convertTable={convertTable}
      paused={paused}
      showTranslation={showTranslation}
      formulaOriginal={formulaOriginal}
      tableOriginal={tableOriginal}
      inlineTools={false}
    />
  );
  const indicator = (
    <>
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
    </>
  );
  if (reflow)
    return (
      <section
        ref={register}
        data-reflow-block={block.id}
        data-block-kind={block.image ? "image" : "text"}
        data-label={block.label}
        data-search-hit={searchHit || undefined}
        className={annotated ? "translation-annotated" : ""}
      >
        <div className="translation-body">
          {showsOriginal(block) ? (
            <div
              data-translation-block={showTranslation ? block.id : undefined}
            >
              {text}
            </div>
          ) : (
            <TranslationText
              {...text.props}
              source={
                <ReflowSource
                  block={block}
                  translation={translation}
                  onCitation={events.citation}
                />
              }
              markTranslation
            />
          )}
        </div>
        {indicator}
      </section>
    );
  return (
    <section
      ref={register}
      data-translation-block={block.id}
      data-block-kind={block.image ? "image" : "text"}
      data-label={block.label}
      data-focused={focused || undefined}
      data-search-hit={searchHit || undefined}
      aria-current={focused || undefined}
      tabIndex={0}
      onClick={(event) => events.click(event, block)}
      onKeyDown={(event) => events.keyDown(event, block)}
      onPointerEnter={(event) => events.pointer(event, block.id)}
      onPointerMove={(event) => events.pointer(event, block.id)}
      onPointerLeave={events.leave}
      className={annotated ? "translation-annotated" : ""}
    >
      <div className="translation-body">{text}</div>
      {indicator}
    </section>
  );
});
