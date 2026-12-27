import { registerTabCloseGuard } from "../document-tab-guards";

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
  readerNavigation,
  doc,
  active,
  adapter,
}: {
  chatSessions: ReturnType<typeof useChatSessions>;
  chatComposer: ReturnType<typeof useChatComposer>;
  annotationState: ReturnType<typeof useAnnotationState>;
  readerNavigation: ReturnType<typeof useReaderNavigation>;
  doc: ReaderDocument;
  active: boolean;
  adapter: ReaderAdapter | undefined;
}) {
  const { sending } = chatSessions;
  const { prompt, quotes, images } = chatComposer;
  const {
    noteOpen,
    note,
    noteSaving,
    annotationSaving,
    setSelection,
    setTranslationSelection,
    setAnnotationTarget,
  } = annotationState;
  const { setLinkPreview } = readerNavigation;
  const closeState = useRef({ busy: false, draft: false, saving: false });
  closeState.current = {
    busy: sending,
    draft:
      !!prompt.trim() ||
      quotes.length > 0 ||
      images.length > 0 ||
      (noteOpen && !!note.trim()),
    saving: noteSaving || annotationSaving.current,
  };
  useEffect(
    () =>
      registerTabCloseGuard(doc.id, () => {
        if (closeState.current.saving)
          return {
            blocked: true,
            message: "批注正在保存，请保存完成后再关闭。",
          };
        if (closeState.current.busy || closeState.current.draft)
          return {
            message:
              "关闭会丢弃未发送的内容和未保存的批注，已保存的记录不会受影响。",
          };
        return null;
      }),
    [doc.id],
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
