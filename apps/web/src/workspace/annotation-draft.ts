import { useState } from "react";
import { toast } from "sonner";
import type {
  Annotation,
  ReaderSelection,
  SelectionAnchor,
} from "@neoread/core";

type DraftTarget =
  | { selection: ReaderSelection; annotationId?: never }
  | { annotationId: string; selection?: never };

export type EditingDraft = DraftTarget & {
  status: "editing";
  draftId: string;
  kind: "note" | "question";
  anchor: SelectionAnchor;
  originalText: string;
  text: string;
  uploading: boolean;
  saving: boolean;
};

export type AnnotationDraft = { status: "closed" } | EditingDraft;

export const isDraftDirty = (draft: AnnotationDraft) =>
  draft.status === "editing" && draft.text !== draft.originalText;

export const isDraftBusy = (draft: AnnotationDraft) =>
  draft.status === "editing" && (draft.saving || draft.uploading);

export const canSaveDraft = (draft: EditingDraft) =>
  !isDraftBusy(draft) &&
  (!!draft.text.trim() ||
    (draft.kind === "note" && !!draft.originalText.trim()));

export function useAnnotationDraft(
  onOpen: () => void,
  persist: (draft: EditingDraft) => Promise<Annotation>,
) {
  const [draft, setDraft] = useState<AnnotationDraft>({ status: "closed" });
  const openDraft = (
    target: DraftTarget,
    kind: EditingDraft["kind"],
    anchor: SelectionAnchor,
    text: string,
  ) => {
    if (isDraftBusy(draft)) {
      toast.info("请等待当前批注保存或上传完成");
      return;
    }
    if (isDraftDirty(draft)) {
      toast.info("请先保存当前批注，或按 Esc 放弃修改");
      return;
    }
    setDraft({
      status: "editing",
      draftId: crypto.randomUUID(),
      ...target,
      kind,
      anchor,
      originalText: text,
      text,
      uploading: false,
      saving: false,
    });
    onOpen();
  };
  const startNewDraft = (
    kind: EditingDraft["kind"],
    source: ReaderSelection,
    anchor: SelectionAnchor,
  ) => openDraft({ selection: source }, kind, anchor, "");
  const editAnnotation = (annotation: Annotation, anchor: SelectionAnchor) =>
    openDraft(
      { annotationId: annotation.id },
      annotation.kind === "question" ? "question" : "note",
      anchor,
      annotation.note,
    );

  // Editor callbacks and async completions belong to the draft that issued
  // them, even when another editor opens at the very same anchor.
  const changeDraft = (change: (current: EditingDraft) => AnnotationDraft) => {
    if (draft.status !== "editing") return;
    setDraft((current) =>
      current.status === "editing" && current.draftId === draft.draftId
        ? change(current)
        : current,
    );
  };
  const updateDraftText = (text: string) =>
    changeDraft((current) => (current.saving ? current : { ...current, text }));
  const setUploading = (uploading: boolean) =>
    changeDraft((current) => ({ ...current, uploading }));
  const cancelDraft = () =>
    changeDraft((current) =>
      isDraftBusy(current) ? current : { status: "closed" },
    );
  const saveDraft = async () => {
    if (draft.status !== "editing" || !canSaveDraft(draft)) return;
    changeDraft((current) => ({ ...current, saving: true }));
    try {
      const saved = await persist(draft);
      changeDraft(() => ({ status: "closed" }));
      return saved;
    } catch (e) {
      changeDraft((current) => ({ ...current, saving: false }));
      toast.error((e as Error).message);
    }
  };

  return {
    draft,
    startNewDraft,
    editAnnotation,
    updateDraftText,
    setUploading,
    cancelDraft,
    saveDraft,
  };
}
