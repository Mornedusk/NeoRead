import { useTranslationContent } from "./useTranslationContent";
import { useReadingSession } from "./useReadingSession";
import { useReadingPosition } from "./useReadingPosition";
import { recordScroll } from "../readers/reader-scroll";
import { useReadingSync } from "./useReadingSync";
import { useTranslationSelection } from "./useTranslationSelection";
import { useReadingAdapter } from "./useReadingAdapter";
import { useParagraphTools } from "./useParagraphTools";
import { useRestoreReading } from "./useRestoreReading";
import { useReadingToolbar } from "./useReadingToolbar";
import { PDFTranslationRow } from "./PDFTranslationRow";
import { readerLayout, updateReaderLayout } from "../neoread-layout";
import { useStableHandlers } from "./useStableHandlers";
import {
  memo,
  useMemo,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";

import { createPortal } from "react-dom";

import type {
  Annotation,
  Document as ReaderDocument,
  PDFBlock,
  Processing,
  ReaderAdapter,
  ReaderEvents,
  ReaderTheme,
  SearchResult,
  TOCItem,
} from "@neoread/core";
import { defaultTheme } from "@neoread/core";

import { Button } from "@neoread/ui/components/button";

import { Popover, PopoverContent } from "@neoread/ui/components/popover";

import { ReaderView } from "../ReaderView";

import { TranslationPanes } from "./TranslationPanes";

import { TranslationText } from "./TranslationText";
import { ImageLightbox, type PreviewImage } from "./blocks/ImageLightbox";
import { useSourceEvents } from "./useSourceEvents";
import { useSentenceMarks } from "./useSentenceMarks";

import { sourceFont, translationFont } from "../appearance";
import { selectSentence } from "../readers/sentence-selection";

import "./translation.css";

import type { BlockPolicy } from "./blocks/presentation";

import type { ReadingMode } from "./reading-mode";

const SourceReader = memo(ReaderView);
export function PDFReadingView({
  document: doc,
  active = true,
  theme,
  readingMode,
  nativeLanguage = false,
  onReadingModeChange,
  annotations,
  blocks,
  processing,
  toolbarHost,
  autoCenterHost,
  pageNavigation,
  searchResults = [],
  searchQuery = "",
  onReady,
  onOutlineChange,
  events,
}: {
  document: ReaderDocument;
  active?: boolean;
  theme: ReaderTheme;
  readingMode: ReadingMode;
  /** The document is already in the reader's first language: no translation modes. */
  nativeLanguage?: boolean;
  onReadingModeChange: (mode: ReadingMode) => void;
  annotations: Annotation[];
  blocks: PDFBlock[];
  processing?: Processing;
  toolbarHost?: HTMLElement | null;
  /** Where the sync toggle renders; null hides it, undefined keeps it in the toolbar. */
  autoCenterHost?: HTMLElement | null;
  pageNavigation?: ReactNode;
  searchResults?: SearchResult[];
  searchQuery?: string;
  onReady: (adapter: ReaderAdapter) => void;
  onOutlineChange: (items: TOCItem[]) => void;
  events: ReaderEvents;
}) {
  const { swapped, sourceWidth } = readerLayout(theme.readerLayout);
  // The PDF engine stays mounted, hidden, for outline, search and navigation.
  const reflow = theme.textReflow === true;
  const sourceOnly = reflow && readingMode === "source";

  const mode = readingMode === "reflow" ? "parallel" : readingMode;
  const paneMode = reflow ? "translation" : mode;

  const [popup, setPopup] = useState<{ block: PDFBlock; rect: DOMRect }>();
  const [preview, setPreview] = useState<PreviewImage>();
  const [engine, setEngine] = useState<ReaderAdapter>();

  const translationContent = useTranslationContent({
    processing,
    doc,
    active,
    blocks,
    theme,
    engine,
    searchResults,
    annotations,
  });
  const {
    error,
    translations,
    byId,
    equationNumbers,
    blockImages,
    imageKey,
    visibleBlocks,
    searchHits,
    annotatedIds,
    figures,
    translate,
  } = translationContent;
  if (
    preview &&
    (!active ||
      paneMode === "source" ||
      preview.render !== blockImages?.subscribe)
  )
    setPreview(undefined);
  const readingSession = useReadingSession({
    translationContent,
    reflow,
    paneMode,
    active,
    mode,
    doc,
    blocks,
    events,
    theme,
    processing,
    sourceOnly,
  });
  const { focusedBlock, root, settled, pressedBlock, selecting, selection } =
    readingSession;
  const readingPosition = useReadingPosition({
    readingSession,
    doc,
    engine,
    active,
    mode,
    reflow,
  });
  const { recordReading } = readingPosition;
  const readingSync = useReadingSync({
    readingSession,
    readingPosition,
    translationContent,
    mode,
    reflow,
    engine,
    readingMode,
    paneMode,
    theme,
    setPopup,
    onReadingModeChange,
    popup,
  });
  const { geometry, input, translatedScroll, changeMode, activePopup } =
    readingSync;
  const readingAdapter = useReadingAdapter({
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
  });
  const { visitCitation, ready, outlineChange } = readingAdapter;
  const paused =
    processing?.enabled === false || processing?.status === "paused";
  const policy = useMemo<BlockPolicy>(
    () => ({
      reflow,
      paused,
      translate: !sourceOnly && !nativeLanguage,
      recognize: !sourceOnly,
      formulaOriginal: theme.formulaOriginal === true,
      tableOriginal: theme.tableOriginal !== false,
    }),
    [
      reflow,
      paused,
      sourceOnly,
      nativeLanguage,
      theme.formulaOriginal,
      theme.tableOriginal,
    ],
  );
  const translationSelection = useTranslationSelection({
    readingSession,
    translationContent,
    events,
    policy,
  });
  const { sourceSelection, translatedSelection, bindPane } =
    translationSelection;
  const paragraphTools = useParagraphTools({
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
  });
  const { hover, overlay, rowEvents } = paragraphTools;
  useRestoreReading({
    readingSession,
    readingSync,
    paragraphTools,
    readingPosition,
    translationContent,
    doc,
    blocks,
    paneMode,
    active,
    engine,
    setPopup,
    readingMode,
    events,
    reflow,
    mode,
  });
  const readingToolbar = useReadingToolbar({
    readingSession,
    readingSync,
    readingPosition,
    translationContent,
    reflow,
    doc,
    engine,
    blocks,
    processing,
    active,
    sourceOnly,
    autoCenterHost,
    nativeLanguage,
    readingMode,
  });
  const { autoCenterButton, toolbar } = readingToolbar;

  useSentenceMarks(
    root,
    engine,
    blocks,
    translations,
    annotations,
    !sourceOnly && theme.linkTranslationAnnotations !== false,
    paneMode,
    events,
    readingSession.rowNodes,
    searchQuery,
    searchResults,
    translationContent.store,
  );

  const sourceAnnotations = useMemo(
    () => annotations.filter((a) => !a.location.translation),
    [annotations],
  );
  const source = useStableHandlers({ ready, outlineChange });
  const sourceEvents = useSourceEvents(
    readingSession,
    readingSync,
    readingPosition,
    hover,
    sourceSelection,
    setPopup,
  );
  return (
    <div
      className="pdf-reading"
      style={
        { "--reading-margin": `${theme.readingMargin}px` } as CSSProperties
      }
      data-reading-mode={mode}
      data-reflow={reflow || undefined}
      ref={root}
      data-theme={theme.mode}
      data-dark-contrast={theme.pdfDarkContrast ?? "soft"}
    >
      {autoCenterHost && createPortal(autoCenterButton, autoCenterHost)}
      {toolbarHost ? createPortal(toolbar, toolbarHost) : toolbar}
      {(mode === "translation" || reflow) && (
        <div className="pdf-reading-controls">
          <div className="pdf-page-navigation">{pageNavigation}</div>
        </div>
      )}
      <TranslationPanes
        mode={paneMode}
        swapped={swapped}
        onSwap={() => updateReaderLayout({ swapped: !swapped })}
        sourceWidth={sourceWidth}
        onSourceWidthChange={(sourceWidth) =>
          updateReaderLayout({ sourceWidth })
        }
        onResizeStart={() => engine?.cancelBlockFocus?.()}
        source={
          <div
            ref={settled.source}
            className="translation-source"
            inert={mode === "translation" || reflow}
            onWheelCapture={() => input("source")}
            onPointerDownCapture={() => input("source")}
            onKeyDownCapture={() => input("source")}
          >
            <SourceReader
              active={active}
              document={doc}
              theme={theme}
              annotations={sourceAnnotations}
              blocks={blocks}
              onReady={source.ready}
              onOutlineChange={source.outlineChange}
              events={sourceEvents}
            />
            {mode !== "translation" && !reflow && (
              <div className="pdf-reading-controls">
                <div className="pdf-page-navigation">{pageNavigation}</div>
              </div>
            )}
          </div>
        }
        translation={
          (reflow || mode !== "source") && (
            <div
              className="translation-document"
              ref={bindPane}
              tabIndex={0}
              aria-label={sourceOnly ? "PDF 原文" : "论文译文"}
              onScroll={(event) => {
                if (recordScroll(event.currentTarget)) hover("translation");
                translatedScroll();
              }}
              onPointerLeave={rowEvents.leave}
              onWheelCapture={() => input("translation")}
              onPointerDownCapture={(event) => {
                // Row controls handle their own presses.
                if (
                  (event.target as Element).closest(
                    ".block-actions, button.translation-image",
                  )
                )
                  return;
                const section = (event.target as Element).closest<HTMLElement>(
                  "section[data-reader-row]",
                );
                pressedBlock.current =
                  section && event.button === 0
                    ? {
                        id: section.dataset.readerRow!,
                        x: event.clientX,
                        y: event.clientY,
                      }
                    : undefined;
                input("translation");
                hover("translation");
                // The viewport itself receives scrollbar presses. Keep following
                // those scrolls while the pointer is down; only text drags select.
                selecting.current = !!section && event.button === 0;
                selection.current = null;
                events.selection(null);
                void engine?.focusSentences?.("", []);
              }}
              onPointerUp={translatedSelection}
              onDoubleClick={(event) => {
                // Select the translated sentence; untranslated text falls
                // back to the sentence around the word.
                const target = event.target as Element;
                const sentence = target.closest(
                  ".translation-sentence, .reflow-sentence",
                );
                const selected = window.getSelection();
                if (sentence && selected) {
                  const range = document.createRange();
                  range.selectNodeContents(sentence);
                  selected.removeAllRanges();
                  selected.addRange(range);
                } else {
                  const section = target.closest("section");
                  if (section) selectSentence(selected, section);
                }
                translatedSelection();
              }}
              onKeyDownCapture={() => input("translation")}
              onKeyUp={translatedSelection}
              onClick={(event) => overlay.current?.click(event.nativeEvent)}
              style={{
                ...(reflow &&
                  !sourceOnly && {
                    "--reflow-source-font": sourceFont(theme.fontFamily),
                    "--reflow-source-size": `${theme.fontSize / (theme.translationFontSize ?? 1)}em`,
                    "--reflow-source-weight":
                      theme.fontWeight === "bold" ? 600 : 400,
                  }),
                fontSize: `${sourceOnly ? theme.fontSize : (theme.translationFontSize ?? 1)}rem`,
                fontFamily: sourceOnly
                  ? sourceFont(theme.fontFamily)
                  : translationFont(theme.translationFontFamily),
                fontWeight: sourceOnly
                  ? theme.fontWeight === "bold"
                    ? 600
                    : 400
                  : (theme.translationFontWeight ??
                        defaultTheme.translationFontWeight) === "bold"
                    ? 600
                    : undefined,
                lineHeight: theme.lineHeight,
              }}
            >
              {!sourceOnly && error && <p role="alert">{error}</p>}
              {!visibleBlocks.length && (
                <p role="status">
                  {doc.byChapter && !reflow
                    ? "还没有译文，点上方按钮开始翻译。"
                    : "正在识别正文，完成后会显示在这里。"}
                </p>
              )}
              <div
                ref={geometry.track}
                style={{ position: "relative", height: geometry.height }}
              >
                {geometry.items.map(({ block, top, overscan }) => (
                  <div
                    key={block.id}
                    data-virtual-row={block.id}
                    data-overscan={overscan || undefined}
                    style={{
                      position: "absolute",
                      insetInline: 0,
                      top,
                      display: "flow-root",
                    }}
                  >
                    <PDFTranslationRow
                      block={block}
                      translation={byId.get(block.id)}
                      policy={policy}
                      focused={focusedBlock === block.id}
                      searchHit={searchHits.has(block.id)}
                      annotated={annotatedIds.has(block.id)}
                      figureNotes={figures.get(block.id)?.join(" ")}
                      formulaNumber={equationNumbers.byFormula.get(block.id)}
                      documentId={doc.id}
                      pageRatio={engine?.pageAspectRatio?.(block.page)}
                      renderImage={blockImages?.subscribe}
                      onPreview={setPreview}
                      imageTheme={imageKey}
                      events={rowEvents}
                    />
                  </div>
                ))}
              </div>
            </div>
          )
        }
      />
      {preview && (
        <ImageLightbox image={preview} onClose={() => setPreview(undefined)} />
      )}
      <Popover
        open={!reflow && !!popup}
        onOpenChange={(open) => {
          if (!open) setPopup(undefined);
        }}
      >
        <PopoverContent
          anchor={
            popup ? { getBoundingClientRect: () => popup.rect } : undefined
          }
          className="translation-popover"
          side="bottom"
          align="end"
        >
          {popup && (
            <>
              <TranslationText
                block={popup.block}
                onCitation={(blockId, label) =>
                  void visitCitation(blockId, label)
                }
                formulaNumber={equationNumbers.byFormula.get(popup.block.id)}
                translation={activePopup}
                pageRatio={engine?.pageAspectRatio?.(popup.block.page)}
                documentId={doc.id}
                renderImage={blockImages?.subscribe}
                imageTheme={imageKey}
                policy={policy}
                retry={() => void translate(popup.block.id)}
                convertAsset={() => void translate(popup.block.id, true)}
              />
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  recordReading({ blockId: popup.block.id, fraction: 0 });
                  changeMode("parallel");
                }}
              >
                进入双栏对照
              </Button>
            </>
          )}
        </PopoverContent>
      </Popover>
    </div>
  );
}
