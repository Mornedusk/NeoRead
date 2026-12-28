import { registerTabCloseGuard } from "../document-tab-guards";
import {
  isDraftBusy,
  isDraftDirty,
  type AnnotationDraft,
} from "./annotation-draft";

import { useEffect, useRef } from "react";

import {
  type Document as ReaderDocument,
  type ReaderAdapter,
} from "@neoread/core";

import { toast } from "sonner";

import { flushProgress } from "../progress";

import type { useChatSessions } from "./useChatSessions";
import type { useChatComposer } from "./useChatComposer";
import type { useAnnotationState } from "./useAnnotationState";
import type { useReaderNavigation } from "./useReaderNavigation";
export function useWorkspaceLifetime({
  chatSessions,
  chatComposer,
  annotationState,
  draft,
  readerNavigation,
  doc,
  active,
  adapter,
}: {
  chatSessions: ReturnType<typeof useChatSessions>;
  chatComposer: ReturnType<typeof useChatComposer>;
  annotationState: ReturnType<typeof useAnnotationState>;
  draft: AnnotationDraft;
  readerNavigation: ReturnType<typeof useReaderNavigation>;
  doc: ReaderDocument;
  active: boolean;
  adapter: ReaderAdapter | undefined;
}) {
  const { sending } = chatSessions;
  const { prompt, quotes, images } = chatComposer;
  const {
    markSaving,
    setSelection,
    setTranslationSelection,
    setAnnotationTarget,
  } = annotationState;
  const { setLinkPreview } = readerNavigation;
  const closeState = useRef({ draft, sending, prompt, quotes, images });
  closeState.current = { draft, sending, prompt, quotes, images };
  useEffect(
    () =>
      registerTabCloseGuard(doc.id, () => {
        const { draft, sending, prompt, quotes, images } = closeState.current;
        if (isDraftBusy(draft) || markSaving.current)
          return {
            blocked: true,
            message:
              draft.status === "editing" && draft.uploading
                ? "批注图片正在上传，请上传完成后再关闭。"
                : "批注正在保存，请保存完成后再关闭。",
          };
        if (
          sending ||
          prompt.trim() ||
          quotes.length ||
          images.length ||
          isDraftDirty(draft)
        )
          return {
            message:
              "关闭会丢弃未发送的内容和未保存的批注，已保存的记录不会受影响。",
          };
        return null;
      }),
    [doc.id, markSaving],
  );
  useEffect(() => {
    if (active) return;
    adapter?.clearSelection();
    setSelection(null);
    setTranslationSelection(null);
    setLinkPreview(null);
    setAnnotationTarget(null);
    void flushProgress().catch((e) => toast.error(e.message));
  }, [active, adapter]);
}
