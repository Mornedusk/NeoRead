import { useRef, useState } from "react";
import { useAnnotationDraft } from "./annotation-draft";

import { api, reportDiagnostic } from "@neoread/api";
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
    selection,
    markSaving,
    setAnnotations,
    setSelection,
    setAnnotationTarget,
    annotationsLoaded,
    annotationTarget,
    annotations,
    setTranslationSelection,
    selectionClipboard,
    chooseColor,
    answering,
    setAnswering,
  } = annotationState;
  const { location } = readerNavigation;
  const { setQuotes, composeInput, send } = chatComposer;
  const { setRight, setRightTab } = readerPanels;
  const recordSaved = (saved: Annotation) =>
    setAnnotations((items) => applySavedAnnotation(items, saved));
  const prepare = async (source: ReaderSelection) =>
    (await adapter?.prepareAnnotation?.(source)) ?? source;

  // Marks own only the selection they started with. A mixed mark's retry
  // cursor lives in that selection's parts, independently of any open note.
  const currentSelection = useRef(selection);
  currentSelection.current = selection;
  const annotate = async (
    kind: "bookmark" | "highlight" | "underline",
    color = markColor,
  ) => {
    const target =
      kind === "bookmark"
        ? (adapter?.getLocation() ?? location)
        : selection?.location;
    if (!target || markSaving.current) return;
    markSaving.current = true;
    let remaining: ReaderSelection | undefined;
    let savedCount = 0;
    try {
      if (kind === "bookmark") {
        const saved = await api.annotate(
          doc.id,
          annotationRequests(kind, null, target, "", color)[0],
        );
        recordSaved(saved);
        toast.success("已添加书签", { id: "neoread-annotation-save" });
        return saved;
      }
      if (!selection) return;
      const saved = await saveAnnotationParts(
        await prepare(selection),
        (part) =>
          api.annotate(
            doc.id,
            annotationRequests(kind, part, target, "", color)[0],
          ),
        (part) => {
          recordSaved(part);
          savedCount++;
        },
        (pending) => {
          remaining = pending;
        },
      );
      if (currentSelection.current === selection) {
        setSelection(null);
        adapter?.clearSelection();
      }
      return saved;
    } catch (e) {
      if (savedCount) {
        reportDiagnostic({
          level: "warn",
          event: "annotation.partial_save",
          detail: kind,
        });
      }
      if (remaining && currentSelection.current === selection)
        setSelection(remaining);
      toast.error(
        savedCount
          ? `部分高亮已保存，其余保存失败：${(e as Error).message}`
          : (e as Error).message,
      );
    } finally {
      markSaving.current = false;
    }
  };
  const [hoveredAnnotation, setHoveredAnnotation] =
    useState<ReaderAnnotationTarget | null>(null);
  const editor = useAnnotationDraft(
    () => {
      setHoveredAnnotation(null);
      adapter?.clearSelection();
    },
    async (draft) => {
      // Notes always address a single side, even on a mixed selection.
      const saved = draft.selection
        ? await api.annotate(
            doc.id,
            annotationRequests(
              draft.kind,
              await prepare(draft.selection),
              draft.selection.location,
              draft.text,
              markColor,
            )[0],
          )
        : await api.updateAnnotationNote(
            doc.id,
            draft.annotationId,
            draft.text,
          );
      recordSaved(saved);
      return saved;
    },
  );

  useAnnotationUndo(
    doc.id,
    (items) => {
      setAnnotations(items);
      setAnnotationTarget(null);
      adapter?.clearSelection();
      setSelection(null);
    },
    () =>
      !active ||
      !annotationsLoaded ||
      markSaving.current ||
      editor.draft.status === "editing",
  );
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
    ...editor,
    askAnnotationAI,
    saveAnnotationText,
    recolor,
    resolveQuestion,
    answerQuestion,
    showAnswer,
  };
}
