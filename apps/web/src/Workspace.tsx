import { useShallow } from "zustand/react/shallow";
import { memo } from "react";
import { useStableHandlers } from "./translation/useStableHandlers";
import type { ReaderEvents } from "@neoread/core";
import { useReaderPanels } from "./workspace/useReaderPanels";
import { useReaderSearch } from "./workspace/useReaderSearch";
import { useAnnotationState } from "./workspace/useAnnotationState";
import { useReaderNavigation } from "./workspace/useReaderNavigation";
import { useChatSessions } from "./workspace/useChatSessions";
import { useChatComposer } from "./workspace/useChatComposer";
import { useAnnotationActions } from "./workspace/useAnnotationActions";
import { useBlockActions } from "./workspace/useBlockActions";
import { useWorkspaceLifetime } from "./workspace/useWorkspaceLifetime";
import { WorkspaceToolbar } from "./workspace/WorkspaceToolbar";
import { ReaderSidebar } from "./workspace/ReaderSidebar";
import { AssistantSidebar } from "./workspace/AssistantSidebar";
import { SelectionTools } from "./workspace/SelectionTools";
import { ReadingPane } from "./readers/note-anchors";
import { ReaderOverlays } from "./workspace/ReaderOverlays";

import { useDocumentTheme } from "./useDocumentTheme";
import { updateReaderLayout } from "./neoread-layout";

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";

import { api } from "@neoread/api";
import {
  type Document as ReaderDocument,
  type ReaderAdapter,
  type TOCItem,
  type ReaderTheme,
  type Processing,
  type PDFBlock,
} from "@neoread/core";

import {
  ResizablePanelGroup,
  ResizablePanel,
  ResizableHandle,
} from "@neoread/ui/components/resizable";

import { toast } from "sonner";

import { ProcessingMonitor } from "./ProcessingStatus";
import { PDFReadingView } from "./translation/PDFReadingView";
import { clampReadingMode, type ReadingMode } from "./translation/reading-mode";
import { useDocumentLanguage } from "./translation/useDocumentLanguage";
import { useReaderStore } from "./store";

const ReadingView = memo(PDFReadingView);
export function Workspace({
  document: doc,
  active = true,
  theme: sharedTheme,
  processing,
  onBack,
  onSettings,
}: {
  document: ReaderDocument;
  active?: boolean;
  theme: ReaderTheme;
  processing?: Processing;
  onBack: () => void;
  onSettings: () => void;
}) {
  const aiConfig = useReaderStore((s) => s.aiConfig);
  const aiModelSaving = useReaderStore((s) => s.aiModelSaving);
  const storedReadingMode = useReaderStore(
    (state) => state.theme.documentReadingModes?.[doc.id] ?? "source",
  );
  const setReadingMode = (mode: ReadingMode) => {
    const state = useReaderStore.getState();
    state.setTheme({
      documentReadingModes: {
        ...state.theme.documentReadingModes,
        [doc.id]: mode,
      },
    });
  };
  const {
    theme: documentTheme,
    setTheme,
    onZoom,
  } = useDocumentTheme(sharedTheme, doc, active);
  const [blocks, setBlocks] = useState<PDFBlock[]>([]);
  // A document in the reader's first language has nothing to compare with a
  // translation, so its translation-only modes stay out of reach.
  const nativeLanguage = useDocumentLanguage(doc, processing);
  const readingMode = clampReadingMode(storedReadingMode, nativeLanguage);
  const sourceReflow =
    readingMode === "source" && documentTheme.sourceReflow === true;
  const reflow = readingMode === "reflow" || sourceReflow;
  const theme = useMemo(
    () => ({ ...documentTheme, textReflow: reflow }),
    [documentTheme, reflow],
  );

  const linkTarget = useReaderStore((s) => s.linkTarget);

  const [adapter, setAdapter] = useState<ReaderAdapter>();
  const [readingToolbar, setReadingToolbar] = useState<HTMLDivElement | null>(
    null,
  );
  const [sourceAutoCenterToolbar, setSourceAutoCenterToolbar] =
    useState<HTMLDivElement | null>(null);

  const readingPane = useRef<HTMLDivElement>(null);

  const readerPanels = useReaderPanels({ theme, adapter, active });
  const {
    immersive,
    left,
    right,
    initialLayout,
    leftPanel,
    rightPanel,
    panelGroup,
  } = readerPanels;
  const readerSearch = useReaderSearch({ readerPanels, doc, active, adapter });
  const { results, searchedQuery } = readerSearch;
  const annotationState = useAnnotationState({ blocks, theme, doc, active });
  const { selection, annotations } = annotationState;
  const readerNavigation = useReaderNavigation({
    annotationState,
    readerPanels,
    adapter,
    doc,
    theme,
    active,
    linkTarget,
  });
  const {
    setReturnLocation,
    setLinkPreview,
    navigationRef,
    setTOC,
    saveLocation,
    pageNavigation,
  } = readerNavigation;
  const chatSessions = useChatSessions({ doc, aiConfig });
  const chatComposer = useChatComposer({
    readerNavigation,
    chatSessions,
    annotationState,
    readerPanels,
    doc,
    adapter,
    aiModelSaving,
    onSettings,
  });
  const annotationActions = useAnnotationActions({
    annotationState,
    readerNavigation,
    chatComposer,
    readerPanels,
    adapter,
    doc,
    active,
    theme,
  });
  const {
    setHoveredAnnotation,
    selectAnnotation,
    selectText,
    contextToolbar,
    setContextAnchor,
  } = annotationActions;
  const blockActions = useBlockActions({
    chatComposer,
    annotationState,
    annotationActions,
    chatSessions,
    readerPanels,
    active,
    doc,
  });
  const { blockAction } = blockActions;
  useWorkspaceLifetime({
    draft: annotationActions.draft,
    chatSessions,
    chatComposer,
    annotationState,
    readerNavigation,
    doc,
    active,
    adapter,
  });

  useEffect(() => {
    if (processing?.phase === "learning") return;
    let alive = true;
    void api
      .blocks(doc.id)
      .then((value) => {
        if (alive) setBlocks(value);
      })
      .catch((e) => toast.error(e.message));
    return () => {
      alive = false;
    };
  }, [
    doc.id,
    doc.type,
    processing?.phase,
    processing?.status,
    processing?.layoutRevision,
    // Book pages parsed in the background add blocks as they arrive.
    processing?.bookLayout?.pagesDone,
  ]);

  // Only the inner split belongs to the reading surface. Sidebar sizing
  // is handled by the panels and the adapter's ResizeObserver.
  const swapped = theme.readerLayout?.swapped;
  const sourceWidth = theme.readerLayout?.sourceWidth;
  const split = useMemo(
    () => ({ swapped, sourceWidth }),
    [swapped, sourceWidth],
  );
  const selectReadingTheme = useShallow((value: ReaderTheme) => ({
    ...value,
    readerLayout: split,
  }));
  const readingTheme = selectReadingTheme(theme);
  const handlers = useStableHandlers({
    onReadingModeChange: setReadingMode,
    onReady: (engine: ReaderAdapter, items: TOCItem[]) => {
      setAdapter(engine);
      setTOC(items);
    },
  });
  const readerEvents = useStableHandlers({
    zoom: onZoom,
    location: saveLocation,
    selection: selectText,
    annotation: selectAnnotation,
    annotationHover: (target) =>
      setHoveredAnnotation((current) =>
        current && target && current.ids.join(",") === target.ids.join(",")
          ? current
          : target,
      ),
    linkPreview: setLinkPreview,
    internalLink: (origin) => {
      navigationRef.current?.remember(origin);
      setReturnLocation(navigationRef.current?.origin);
    },
    blockAction,
  } satisfies ReaderEvents);
  return (
    <div className="workspace" data-immersive={immersive || undefined}>
      <WorkspaceToolbar
        readerNavigation={readerNavigation}
        readerPanels={readerPanels}
        annotationActions={annotationActions}
        onBack={onBack}
        setReadingToolbar={setReadingToolbar}
        setSourceAutoCenterToolbar={setSourceAutoCenterToolbar}
        theme={theme}
        setTheme={setTheme}
        readingMode={readingMode}
        onSettings={onSettings}
        doc={doc}
      />
      <ResizablePanelGroup
        orientation="horizontal"
        className="neoread-panels"
        // react-resizable-panels clips the group, cutting the tray shadows.
        style={{ overflow: "visible" }}
        elementRef={panelGroup}
        defaultLayout={initialLayout.current}
        onLayoutChanged={(sizes, { isUserInteraction }) => {
          if (isUserInteraction && !immersive) {
            updateReaderLayout({
              navigationOpen: sizes.navigation > 0,
              assistantOpen: sizes.assistant > 0,
              ...(sizes.navigation > 0
                ? { navigationWidth: sizes.navigation }
                : {}),
              ...(sizes.assistant > 0
                ? { assistantWidth: sizes.assistant }
                : {}),
            });
          }
        }}
        onPointerDownCapture={(event) => {
          if (
            (event.target as Element).closest('[data-slot="resizable-handle"]')
          ) {
            adapter?.cancelBlockFocus?.();
            panelGroup.current?.removeAttribute("data-toggling");
          }
        }}
      >
        <ResizablePanel
          id="navigation"
          panelRef={leftPanel}
          collapsible
          collapsedSize={0}
          style={{ overflow: "hidden" }}
          defaultSize="15%"
          minSize="180px"
          maxSize="30%"
        >
          <ReaderSidebar
            readerPanels={readerPanels}
            readerNavigation={readerNavigation}
            annotationState={annotationState}
            readerSearch={readerSearch}
            doc={doc}
            blocks={blocks}
            active={active}
          />
        </ResizablePanel>
        <ResizableHandle
          disabled={!left}
          className={left ? "" : "sidebar-handle-closed"}
        />
        <ResizablePanel id="reading" minSize="30%">
          <div
            className="reading-pane"
            // Figure note badges share the note cards' opacity.
            style={
              {
                "--annotation-card-opacity": theme.annotationCardOpacity ?? 0.8,
              } as CSSProperties
            }
            ref={readingPane}
            onContextMenu={(event) => {
              // Readers may rebuild the text (sides, parts), so keep their own.
              const text = selection?.text.replace(/\s+/g, "");
              if (!contextToolbar || !text) return;
              event.preventDefault();
              setContextAnchor({
                text,
                anchor: {
                  x: event.clientX,
                  top: event.clientY,
                  bottom: event.clientY,
                },
              });
            }}
          >
            <ReadingView
              active={active}
              readingMode={readingMode}
              nativeLanguage={nativeLanguage}
              onReadingModeChange={handlers.onReadingModeChange}
              document={doc}
              theme={readingTheme}
              annotations={annotations}
              blocks={blocks}
              processing={processing}
              toolbarHost={readingToolbar}
              autoCenterHost={sourceAutoCenterToolbar}
              pageNavigation={pageNavigation}
              searchResults={results}
              searchQuery={searchedQuery}
              onReady={handlers.onReady}
              events={readerEvents}
            />
            {active && processing?.documentId === doc.id && (
              <ProcessingMonitor
                placement="reader"
                key={doc.id}
                title={doc.title}
                job={processing}
                onSettings={onSettings}
              />
            )}
            <SelectionTools
              annotationState={annotationState}
              annotationActions={annotationActions}
              chatComposer={chatComposer}
              readingPane={readingPane}
              adapter={adapter}
              sourceReflow={sourceReflow}
              nativeLanguage={nativeLanguage}
            />
          </div>
        </ResizablePanel>
        <ResizableHandle
          disabled={!right}
          className={right ? "" : "sidebar-handle-closed"}
        />
        <ResizablePanel
          id="assistant"
          panelRef={rightPanel}
          collapsible
          collapsedSize={0}
          style={{ overflow: "hidden" }}
          defaultSize="25%"
          minSize="250px"
          maxSize="45%"
        >
          <AssistantSidebar
            chatComposer={chatComposer}
            readerPanels={readerPanels}
            annotationState={annotationState}
            chatSessions={chatSessions}
            readerNavigation={readerNavigation}
            annotationActions={annotationActions}
            theme={theme}
            doc={doc}
            aiModelSaving={aiModelSaving}
            adapter={adapter}
            onSettings={onSettings}
            active={active}
          />
        </ResizablePanel>
      </ResizablePanelGroup>

      <ReadingPane value={{ pane: readingPane, active }}>
        <ReaderOverlays
          annotationState={annotationState}
          annotationActions={annotationActions}
          chatSessions={chatSessions}
          readerNavigation={readerNavigation}
          chatComposer={chatComposer}
          doc={doc}
          active={active}
          sourceReflow={sourceReflow}
          nativeLanguage={nativeLanguage}
          theme={theme}
        />
      </ReadingPane>
    </div>
  );
}
