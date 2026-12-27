import { useAnnotationUpdates } from "../useAnnotationUpdates";

import { useMemo, useRef, useState } from "react";

import {
  type Annotation,
  type Document as ReaderDocument,
  type ReaderSelection,
  type ReaderAnnotationTarget,
  type SelectionAnchor,
  type ReaderTheme,
  type PDFBlock,
} from "@neoread/core";

import { figureImages } from "../readers/figure-notes";

import { useAnnotationDeletion } from "../useAnnotationDeletion";
import { highlightPalette } from "../annotations";

import { useSelectionClipboard } from "../useSelectionClipboard";

import { useReaderStore } from "../store";

// Empty snapshots are common on initial load. Preserve identity so an
// empty revision cannot invalidate the PDF annotation layer.
const emptyAnnotations: Annotation[] = [];
export function useAnnotationState({
  blocks,
  theme,
  doc,
  active,
}: {
  blocks: PDFBlock[];
  theme: ReaderTheme;
  doc: ReaderDocument;
  active: boolean;
}) {
  const [annotationsLoaded, setAnnotationsLoaded] = useState(false);
  const [translationSelection, setTranslationSelection] =
    useState<ReaderSelection | null>(null);
  const [selection, setSelection] = useState<ReaderSelection | null>(null);
  const [annotations, setAnnotations] = useState(emptyAnnotations);
  const notedFigures = useMemo(
    () => figureImages(annotations, blocks),
    [annotations, blocks],
  );
  const annotationSaving = useRef(false);
  const [noteSaving, setNoteSaving] = useState(false);
  const selectionClipboard = useSelectionClipboard(theme.autoCopySelection);
  const [annotationTarget, setAnnotationTarget] =
    useState<ReaderAnnotationTarget | null>(null);
  const { deleting, remove: removeAnnotation } = useAnnotationDeletion(
    doc.id,
    (id) => {
      setAnnotations((items) => items.filter((item) => item.id !== id));
      setAnnotationTarget((target) => {
        if (!target) return null;
        const ids = target.ids.filter((item) => item !== id);
        return ids.length ? { ...target, ids } : null;
      });
    },
  );
  const [note, setNote] = useState("");
  const [noteAnchor, setNoteAnchor] = useState<SelectionAnchor | null>(null);
  const noteOpen = !!noteAnchor;
  const [noteKind, setNoteKind] = useState<"note" | "question">("note");
  const palette = highlightPalette(useReaderStore((s) => s.theme));
  const [savedColor, setMarkColor] = useState<string>(() => {
    try {
      return localStorage.getItem("neoread.mark-color") || "";
    } catch {
      return "";
    }
  });
  // The last color used, while it is still in the palette.
  const markColor = palette.some((c) => c.value === savedColor)
    ? savedColor
    : palette[0].value;
  const chooseColor = (color: string) => {
    setMarkColor(color);
    try {
      localStorage.setItem("neoread.mark-color", color);
    } catch {
      /* the color only lasts for this session */
    }
  };
  const [answering, setAnswering] = useState<Set<string>>(new Set());
  const [exportingNotes, setExportingNotes] = useState(false);
  const [editingAnnotation, setEditingAnnotation] = useState<Annotation | null>(
    null,
  );
  const [noteSelection, setNoteSelection] = useState<ReaderSelection | null>(
    null,
  );
  useAnnotationUpdates(
    doc.id,
    (items) => {
      setAnnotations(items.length ? items : emptyAnnotations);
      setAnnotationsLoaded(true);
    },
    () => {
      setAnnotations(emptyAnnotations);
      setAnnotationsLoaded(false);
    },
    active,
  );
  return {
    annotationsLoaded,
    translationSelection,
    setTranslationSelection,
    selection,
    setSelection,
    annotations,
    setAnnotations,
    notedFigures,
    annotationSaving,
    noteSaving,
    setNoteSaving,
    selectionClipboard,
    annotationTarget,
    setAnnotationTarget,
    deleting,
    removeAnnotation,
    note,
    setNote,
    noteAnchor,
    setNoteAnchor,
    noteOpen,
    noteKind,
    setNoteKind,
    markColor,
    chooseColor,
    answering,
    setAnswering,
    exportingNotes,
    setExportingNotes,
    editingAnnotation,
    setEditingAnnotation,
    noteSelection,
    setNoteSelection,
  };
}
