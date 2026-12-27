import { useEffect } from "react";

import { blockImageURL } from "@neoread/api";
import {
  type Document as ReaderDocument,
  type ReaderAdapter,
  type ReaderSelection,
  type PDFBlock,
  type PDFBlockAction,
  type ImageAttachment,
} from "@neoread/core";

import { toast } from "sonner";

import { setNotedFigure, takeBlockActionAnchor } from "../BlockActions";
import { figureBlock, figureSelection } from "../readers/figure-notes";

import { copyImage, copyText } from "../chat/clipboard";

import type { useChatComposer } from "./useChatComposer";
import type { useAnnotationState } from "./useAnnotationState";
import type { useAnnotationActions } from "./useAnnotationActions";
import type { useChatSessions } from "./useChatSessions";
import type { useReaderPanels } from "./useReaderPanels";
export function useBlockActions({
  chatComposer,
  annotationState,
  annotationActions,
  chatSessions,
  readerPanels,
  adapter,
  active,
  doc,
}: {
  chatComposer: ReturnType<typeof useChatComposer>;
  annotationState: ReturnType<typeof useAnnotationState>;
  annotationActions: ReturnType<typeof useAnnotationActions>;
  chatSessions: ReturnType<typeof useChatSessions>;
  readerPanels: ReturnType<typeof useReaderPanels>;
  adapter: ReaderAdapter | undefined;
  active: boolean;
  doc: ReaderDocument;
}) {
  const { send, setPreviewImage, images, composeInput, setImages } =
    chatComposer;
  const {
    annotations,
    setNoteKind,
    setEditingAnnotation,
    setNoteSelection,
    setNote,
    setNoteAnchor,
    removeAnnotation,
  } = annotationState;
  const { editAnnotationNote, setHoveredAnnotation } = annotationActions;
  const { sending } = chatSessions;
  const { setRight, setRightTab } = readerPanels; // Requests from the translation pane quote the translation after its source.
  const explainBlock = (
    source: ReaderSelection,
    translation?: ReaderSelection,
  ) =>
    void send(
      "解释一下这段内容。",
      translation ? [source, translation] : [source],
    );
  // A figure has one note: its badge's note opens for editing instead.
  const noteFigure = (block: PDFBlock) => {
    const anchor = takeBlockActionAnchor();
    if (!anchor) return;
    const existing = annotations.find((a) => figureBlock(a, [block]));
    if (existing) {
      editAnnotationNote(existing, anchor);
      return;
    }
    setHoveredAnnotation(null);
    setNoteKind("note");
    setEditingAnnotation(null);
    setNoteSelection(figureSelection(block));
    setNote("");
    setNoteAnchor(anchor);
    adapter?.clearSelection();
  };
  // Toolbars of noted image blocks offer to delete the note.
  useEffect(() => {
    if (!active) return;
    return setNotedFigure((block) =>
      annotations.some(
        (a) => a.note.trim() && figureBlock(a, [block as PDFBlock]),
      ),
    );
  }, [active, annotations]);
  const removeFigureNote = (block: PDFBlock) => {
    // The noted match is what showed the button; never a plain highlight.
    const existing = annotations.find(
      (a) => a.note.trim() && figureBlock(a, [block]),
    );
    if (existing) void removeAnnotation(existing.id);
  };
  const blockAction = (
    block: PDFBlock,
    action: PDFBlockAction,
    translation?: ReaderSelection,
  ) => {
    if (action === "copy") {
      if (block.image)
        void copyImage(
          blockImageURL(doc.id, block.id, block.image),
          (block.caption || block.text).trim(),
        );
      else void copyText(block.text.trim());
      return;
    }
    if (!block.image) {
      if (action === "explain")
        explainBlock(
          {
            text: block.text,
            location: {
              type: "pdf",
              page: block.page,
              quote: block.text,
              rects: [block.bounds],
            },
          },
          translation,
        );
      return;
    }
    if (action === "removeNote") {
      removeFigureNote(block);
      return;
    }
    if (action === "note") {
      noteFigure(block);
      return;
    }
    const image: ImageAttachment = {
      id: block.id,
      page: block.page,
      label: block.label,
      caption: block.caption,
    };
    if (action === "preview") {
      setPreviewImage(image);
      return;
    }
    if (sending) {
      toast.info("请等待当前回答完成");
      return;
    }
    setRight(true);
    setRightTab("ai");
    if (action === "explain") {
      void send(
        "解释一下这张图和里面的符号在文中的意思。",
        [],
        false,
        [image],
        true,
      );
      return;
    }
    if (images.some((item) => item.id === image.id)) {
      composeInput.current?.focus();
      return;
    }
    if (images.length >= 4) {
      toast.info("每次最多附加 4 张图片");
      return;
    }
    setImages((current) => [...current, image]);
    requestAnimationFrame(() => composeInput.current?.focus());
  };
  return { blockAction };
}
