import { SelectionTranslation } from "../SelectionTranslation";

import { LinkPreviewPanel } from "../LinkPreviewPanel";
import { AnnotationHoverCard } from "../AnnotationHoverCard";

import { blockImageURL } from "@neoread/api";
import {
  type Document as ReaderDocument,
  type ReaderTheme,
  neoreadLink,
} from "@neoread/core";

import { toast } from "sonner";

import { ImagePreview, imageLabel } from "../ImagePreview";

import { LazyExportDocumentDialog } from "../LazyExportDocumentDialog";

import { useReaderStore } from "../store";

import type { useAnnotationState } from "./useAnnotationState";
import type { useAnnotationActions } from "./useAnnotationActions";
import type { useChatSessions } from "./useChatSessions";
import type { useReaderNavigation } from "./useReaderNavigation";
import type { useChatComposer } from "./useChatComposer";
export function ReaderOverlays({
  annotationState,
  annotationActions,
  chatSessions,
  readerNavigation,
  chatComposer,
  doc,
  active,
  sourceReflow,
  nativeLanguage,
  theme,
}: {
  annotationState: ReturnType<typeof useAnnotationState>;
  annotationActions: ReturnType<typeof useAnnotationActions>;
  chatSessions: ReturnType<typeof useChatSessions>;
  readerNavigation: ReturnType<typeof useReaderNavigation>;
  chatComposer: ReturnType<typeof useChatComposer>;
  doc: ReaderDocument;
  active: boolean;
  sourceReflow: boolean;
  nativeLanguage: boolean;
  theme: ReaderTheme;
}) {
  const {
    translationSelection,
    setTranslationSelection,
    selection,
    noteOpen,
    annotations,
    noteAnchor,
    noteKind,
    editingAnnotation,
    note,
    noteSaving,
    setNote,
    setNoteAnchor,
    setNoteSelection,
    setEditingAnnotation,
    removeAnnotation,
    exportingNotes,
    setExportingNotes,
  } = annotationState;
  const { hoveredAnnotation, annotate, answerQuestion, editAnnotationNote } =
    annotationActions;
  const { provider } = chatSessions;
  const { linkPreview, setLinkPreview, visitReference } = readerNavigation;
  const { previewImage, renderPreviewImage, setPreviewImage } = chatComposer;
  return (
    <>
      <SelectionTranslation
        key={`selection-${doc.id}`}
        selection={
          active && !sourceReflow && !nativeLanguage
            ? translationSelection
            : null
        }
        onClose={() => setTranslationSelection(null)}
      />
      <AnnotationHoverCard
        target={active && !selection && !noteOpen ? hoveredAnnotation : null}
        annotations={annotations}
        editor={
          active && noteAnchor
            ? {
                anchor: noteAnchor,
                documentId: doc.id,
                kind: noteKind,
                annotationId: editingAnnotation?.id,
                editing: !!editingAnnotation,
                initial: editingAnnotation?.note ?? "",
                value: note,
                saving: noteSaving,
                canAnswer: !!provider,
                onChange: setNote,
                onSave: () => void annotate(noteKind, note),
                onSaveAndAnswer: () =>
                  void annotate("question", note).then((saved) => {
                    if (saved) void answerQuestion(saved);
                  }),
                onClose: () => {
                  setNoteAnchor(null);
                  setNoteSelection(null);
                  setEditingAnnotation(null);
                },
              }
            : null
        }
        onEdit={editAnnotationNote}
        onDelete={(annotation) => void removeAnnotation(annotation.id)}
        alwaysShow={active && theme.alwaysShowAnnotationCards !== false}
        opacity={theme.annotationCardOpacity ?? 0.8}
        layouts={theme.annotationCardLayouts}
        onLayout={(id, layout) => {
          const state = useReaderStore.getState();
          state.setTheme({
            annotationCardLayouts: {
              ...state.theme.annotationCardLayouts,
              [id]: layout,
            },
          });
        }}
      />
      <LinkPreviewPanel
        key={`preview-${doc.id}`}
        preview={active ? linkPreview : null}
        onDismiss={() => setLinkPreview(null)}
        onNavigate={(location) =>
          void visitReference(location, "").catch((error) =>
            toast.error(String(error)),
          )
        }
        renderKey={`${theme.mode}:${theme.pdfDarkContrast}`}
      />
      {active && previewImage && (
        <ImagePreview
          key={previewImage.id}
          title={imageLabel(previewImage)}
          alt={previewImage.caption || imageLabel(previewImage)}
          src={blockImageURL(doc.id, previewImage.id)}
          render={renderPreviewImage}
          onClose={() => setPreviewImage(undefined)}
        />
      )}
      {active && exportingNotes && (
        <LazyExportDocumentDialog
          key={`export-${doc.id}`}
          documents={[doc]}
          annotations={annotations}
          link={(a) => neoreadLink({ id: doc.id, annotation: a.id })}
          onClose={() => setExportingNotes(false)}
        />
      )}
    </>
  );
}
