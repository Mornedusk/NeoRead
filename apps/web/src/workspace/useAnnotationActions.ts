import { useState } from "react";

import { api } from "@neoread/api";
import {
  type Annotation,
  type Document as ReaderDocument,
  type ReaderAdapter,
  type ReaderSelection,
  type ReaderAnnotationTarget,
  type SelectionAnchor,
  type ReaderTheme,
} from "@neoread/core";

import { toast } from "sonner";

import { useAnnotationUndo } from "../useAnnotationUndo";

import {
  activeAnnotation,
  annotationRequests,
  applySavedAnnotation,
  saveAnnotationParts,
} from "../annotations";

import type { useAnnotationState } from "./useAnnotationState";
import type { useReaderNavigation } from "./useReaderNavigation";
import type { useChatComposer } from "./useChatComposer";
import type { useReaderPanels } from "./useReaderPanels";
export function useAnnotationActions({
  annotationState,
  readerNavigation,
  chatComposer,
  readerPanels,
  adapter,
  doc,
  active,
  theme,
}: {
  annotationState: ReturnType<typeof useAnnotationState>;
  readerNavigation: ReturnType<typeof useReaderNavigation>;
  chatComposer: ReturnType<typeof useChatComposer>;
  readerPanels: ReturnType<typeof useReaderPanels>;
  adapter: ReaderAdapter | undefined;
  doc: ReaderDocument;
  active: boolean;
  theme: ReaderTheme;
}) {
  const {
    markColor,
    noteSelection,
    selection,
    annotationSaving,
    setNoteSaving,
    editingAnnotation,
    setAnnotations,
    setNoteSelection,
    setSelection,
    setNoteAnchor,
    setEditingAnnotation,
    setNote,
    setAnnotationTarget,
    annotationsLoaded,
    noteOpen,
    annotationTarget,
    annotations,
    setTranslationSelection,
    selectionClipboard,
    setNoteKind,
    chooseColor,
    answering,
    setAnswering,
  } = annotationState;
  const { location } = readerNavigation;
  const { setQuotes, composeInput, send } = chatComposer;
  const { setRight, setRightTab } = readerPanels;
  const annotate = async (
    kind: Annotation["kind"],
    noteText = "",
    color = markColor,
  ) => {
    const written = kind === "note" || kind === "question";
    const source = written ? noteSelection : selection;
    const target =
      kind === "bookmark"
        ? (adapter?.getLocation() ?? location)
        : source?.location;
    if (!target || annotationSaving.current) return;
    annotationSaving.current = true;
    setNoteSaving(written);
    let savedCount = 0;
    try {
      const prepared =
        source && kind !== "bookmark" && !editingAnnotation
          ? ((await adapter?.prepareAnnotation?.(source)) ?? source)
          : source;
      // Notes keep their single positioned side. Highlights with
      // mixed selections retain independent parts with partial-save recovery.
      const selected =
        written && prepared ? { ...prepared, parts: undefined } : prepared;
      const a =
        written && editingAnnotation
          ? await api.updateAnnotationNote(
              doc.id,
              editingAnnotation.id,
              noteText,
            )
          : await saveAnnotationParts(
              kind === "bookmark"
                ? { text: "", location: target }
                : (selected ?? { text: "", location: target }),
              (part) =>
                api.annotate(
                  doc.id,
                  annotationRequests(kind, part, target, noteText, color)[0],
                ),
              (saved) => {
                setAnnotations((items) => applySavedAnnotation(items, saved));
                savedCount++;
              },
              (pending) => {
                if (written) setNoteSelection(pending);
                else setSelection(pending);
              },
            );
      if (written && editingAnnotation)
        setAnnotations((items) => applySavedAnnotation(items, a));
      adapter?.clearSelection();
      if (kind === "bookmark")
        toast.success("已添加书签", { id: "neoread-annotation-save" });
      setNoteAnchor(null);
      setNoteSelection(null);
      setEditingAnnotation(null);
      setNote("");
      return a;
    } catch (e) {
      toast.error(
        savedCount
          ? `部分高亮已保存，其余保存失败：${(e as Error).message}`
          : (e as Error).message,
      );
    } finally {
      annotationSaving.current = false;
      setNoteSaving(false);
    }
  };
  useAnnotationUndo(
    doc.id,
    (items) => {
      setAnnotations(items);
      setAnnotationTarget(null);
      adapter?.clearSelection();
      setSelection(null);
    },
    () => !active || !annotationsLoaded || annotationSaving.current || noteOpen,
  );

  const [hoveredAnnotation, setHoveredAnnotation] =
    useState<ReaderAnnotationTarget | null>(null);
  const selectedAnnotation = annotationTarget
    ? activeAnnotation(annotations, annotationTarget.ids)
    : undefined;
  const selectAnnotation = (target: ReaderAnnotationTarget | null) => {
    if (target) setTranslationSelection(null);
    setHoveredAnnotation(null);
    setAnnotationTarget(target);
    const annotation = target
      ? activeAnnotation(annotations, target.ids)
      : undefined;
    selectionClipboard.annotation(annotation);
  };
  const selectText = (next: ReaderSelection | null) => {
    if (next) {
      setHoveredAnnotation(null);
      setTranslationSelection(null);
    }
    setSelection(next);
    if (!next) setContextAnchor(null);
    selectionClipboard.selection(next);
  };
  // Optionally the selection toolbar waits for a right click on the selection;
  // a right click recaptures the selection, so match it by text, not identity.
  const contextToolbar = theme.selectionToolbarOnContextMenu === true;
  const [contextAnchor, setContextAnchor] = useState<{
    text: string;
    anchor: SelectionAnchor;
  } | null>(null);
  const toolbarAnchor = contextToolbar
    ? contextAnchor &&
      selection?.text.replace(/\s+/g, "") === contextAnchor.text
      ? contextAnchor.anchor
      : undefined
    : selection?.anchor;
  const editAnnotationNote = (
    annotation: Annotation,
    anchor: SelectionAnchor,
  ) => {
    setHoveredAnnotation(null);
    setNoteKind(annotation.kind === "question" ? "question" : "note");
    setEditingAnnotation(annotation);
    setNoteSelection({ text: annotation.quote, location: annotation.location });
    setNote(annotation.note);
    setNoteAnchor(anchor);
    adapter?.clearSelection();
  };
  const askAnnotationAI = (annotation: Annotation) => {
    const quote = { text: annotation.quote, location: annotation.location };
    setQuotes((items) =>
      [
        ...items.filter(
          (item) =>
            JSON.stringify(item.location) !== JSON.stringify(quote.location),
        ),
        quote,
      ].slice(-6),
    );
    setRight(true);
    setRightTab("ai");
    adapter?.clearSelection();
    requestAnimationFrame(() => composeInput.current?.focus());
  };
  const saveAnnotationText = async (
    annotation: Annotation,
    patch: { note: string; tags: string[] },
  ) => {
    try {
      const saved = await api.updateAnnotation(doc.id, annotation.id, patch);
      setAnnotations((items) => applySavedAnnotation(items, saved));
      return true;
    } catch (e) {
      toast.error((e as Error).message);
      return false;
    }
  };
  const recolor = async (annotation: Annotation, color: string) => {
    chooseColor(color);
    try {
      const saved = await api.updateAnnotation(doc.id, annotation.id, {
        color,
      });
      setAnnotations((items) => applySavedAnnotation(items, saved));
    } catch (e) {
      toast.error((e as Error).message);
    }
  };
  const resolveQuestion = async (annotation: Annotation, resolved: boolean) => {
    try {
      const saved = await api.updateAnnotation(doc.id, annotation.id, {
        resolved,
      });
      setAnnotations((items) => applySavedAnnotation(items, saved));
    } catch (e) {
      toast.error((e as Error).message);
    }
  };
  /** Ask the AI and keep its saved answer linked to the question. */
  const answerQuestion = async (annotation: Annotation) => {
    if (answering.has(annotation.id)) return;
    setAnswering((ids) => new Set(ids).add(annotation.id));
    try {
      const answerId = await send(
        `回答一下我阅读时的这个问题：${annotation.note}`,
        annotation.quote
          ? [{ text: annotation.quote, location: annotation.location }]
          : [],
        !annotation.quote,
      );
      if (!answerId) return;
      const saved = await api.updateAnnotation(doc.id, annotation.id, {
        answerId,
      });
      setAnnotations((items) => applySavedAnnotation(items, saved));
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setAnswering((ids) => {
        const next = new Set(ids);
        next.delete(annotation.id);
        return next;
      });
    }
  };
  const showAnswer = (messageId: string) => {
    setRight(true);
    setRightTab("ai");
    requestAnimationFrame(() =>
      document
        .querySelector(`[data-message-id="${CSS.escape(messageId)}"]`)
        ?.scrollIntoView({ block: "start" }),
    );
  };
  return {
    annotate,
    hoveredAnnotation,
    setHoveredAnnotation,
    selectedAnnotation,
    selectAnnotation,
    selectText,
    contextToolbar,
    setContextAnchor,
    toolbarAnchor,
    editAnnotationNote,
    askAnnotationAI,
    saveAnnotationText,
    recolor,
    resolveQuestion,
    answerQuestion,
    showAnswer,
  };
}
