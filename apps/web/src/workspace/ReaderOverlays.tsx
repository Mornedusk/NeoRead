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
    annotations,
    removeAnnotation,
    exportingNotes,
    setExportingNotes,
  } = annotationState;
  const {
    draft,
    hoveredAnnotation,
    editAnnotation,
    saveDraft,
    answerQuestion,
    updateDraftText,
    setUploading,
    cancelDraft,
  } = annotationActions;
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
        target={
          active && !selection && draft.status === "closed"
            ? hoveredAnnotation
            : null
        }
        annotations={annotations}
        editor={
          draft.status === "editing" && (active || draft.uploading)
            ? {
                ...draft,
                // A pending paste needs its insertion point until the upload settles.
                hidden: !active,
                documentId: doc.id,
                canAnswer: !!provider,
                onChange: updateDraftText,
                onUploadingChange: setUploading,
                onSave: () => void saveDraft(),
                onSaveAndAnswer: () =>
                  void saveDraft().then((saved) => {
                    if (saved) void answerQuestion(saved);
                  }),
                onClose: cancelDraft,
              }
            : null
        }
        onEdit={editAnnotation}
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
