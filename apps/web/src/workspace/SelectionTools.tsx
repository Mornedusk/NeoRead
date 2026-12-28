import { tone } from "../tone";
import {
  Languages,
  Sparkles,
  Underline,
  StickyNote,
  Quote,
  CircleHelp,
} from "lucide-react";

import { type ReaderAdapter } from "@neoread/core";

import { SelectionToolbar } from "../SelectionToolbar";
import { AnnotationToolbar } from "../AnnotationToolbar";

import { ColorSwatches } from "../ColorSwatches";

import { IconButton } from "./IconButton";
import type { RefObject } from "react";
import type { useAnnotationState } from "./useAnnotationState";
import type { useAnnotationActions } from "./useAnnotationActions";
import type { useChatComposer } from "./useChatComposer";
export function SelectionTools({
  annotationState,
  annotationActions,
  chatComposer,
  readingPane,
  adapter,
  sourceReflow,
  nativeLanguage,
}: {
  annotationState: ReturnType<typeof useAnnotationState>;
  annotationActions: ReturnType<typeof useAnnotationActions>;
  chatComposer: ReturnType<typeof useChatComposer>;
  readingPane: RefObject<HTMLDivElement | null>;
  adapter: ReaderAdapter | undefined;
  sourceReflow: boolean;
  nativeLanguage: boolean;
}) {
  const {
    selection,
    annotationTarget,
    deleting,
    removeAnnotation,
    chooseColor,
    setNoteKind,
    setEditingAnnotation,
    setNoteSelection,
    setNote,
    setNoteAnchor,
    setTranslationSelection,
    setSelection,
  } = annotationState;
  const {
    selectedAnnotation,
    editAnnotationNote,
    askAnnotationAI,
    answerQuestion,
    recolor,
    toolbarAnchor,
    annotate,
  } = annotationActions;
  const { send, addQuote } = chatComposer;
  return (
    <>
      {!selection && annotationTarget && selectedAnnotation && (
        <AnnotationToolbar
          annotation={selectedAnnotation}
          anchor={annotationTarget.anchor}
          pane={readingPane}
          deleting={deleting.has(selectedAnnotation.id)}
          onDelete={(id) => void removeAnnotation(id)}
          onNote={(annotation) =>
            editAnnotationNote(annotation, annotationTarget.anchor)
          }
          onAskAI={askAnnotationAI}
          onAnswer={(annotation) => void answerQuestion(annotation)}
          onColor={(annotation, color) => void recolor(annotation, color)}
        />
      )}
      {toolbarAnchor && selection && (
        <SelectionToolbar anchor={toolbarAnchor} pane={readingPane}>
          <ColorSwatches
            action="高亮"
            onPick={(color) => {
              chooseColor(color);
              void annotate("highlight", "", color);
            }}
          />
          <IconButton label="下划线" onClick={() => void annotate("underline")}>
            <Underline />
          </IconButton>
          <IconButton
            label="添加批注"
            onClick={() => {
              setNoteKind("note");
              setEditingAnnotation(null);
              setNoteSelection(selection);
              setNote("");
              setNoteAnchor(toolbarAnchor);
              adapter?.clearSelection();
            }}
          >
            <StickyNote {...tone("attention")} />
          </IconButton>
          <IconButton
            label="提问"
            onClick={() => {
              setNoteKind("question");
              setEditingAnnotation(null);
              setNoteSelection(selection);
              setNote("");
              setNoteAnchor(toolbarAnchor);
              adapter?.clearSelection();
            }}
          >
            <CircleHelp {...tone("agent")} />
          </IconButton>
          <IconButton
            label="问 AI"
            onClick={() => void send("解释一下这段内容。", [selection])}
          >
            <Sparkles {...tone("agent")} />
          </IconButton>
          <IconButton label="加入对话" onClick={addQuote}>
            <Quote />
          </IconButton>
          {!sourceReflow && !nativeLanguage && (
            <IconButton
              label="划词翻译"
              onClick={() => {
                setTranslationSelection(selection);
                setSelection(null);
                adapter?.clearSelection();
              }}
            >
              <Languages />
            </IconButton>
          )}
        </SelectionToolbar>
      )}
    </>
  );
}
