import { CustomPrompts } from "../chat/CustomPrompts";

import { useSyncExternalStore, type CSSProperties } from "react";

import {
  ArrowLeft,
  BookOpen,
  Sparkles,
  MessageSquare,
  X,
  StickyNote,
  Send,
  Square,
  Quote,
} from "lucide-react";
import { blockImageURL } from "@neoread/api";
import {
  type Document as ReaderDocument,
  type ReaderAdapter,
  type ReaderTheme,
  type ImageAttachment,
} from "@neoread/core";
import { Button } from "@neoread/ui/components/button";

import {
  Tabs,
  TabsList,
  TabsTrigger,
  TabsContent,
} from "@neoread/ui/components/tabs";

import { toast } from "sonner";
import { ModelSelector } from "../ModelSelector";
import { LiveSourceReferences, SourceReferences } from "../SourceReferences";

import { SessionPicker } from "../chat/SessionPicker";
import { ChatCommandInput } from "../chat/ChatCommandInput";

import { AssistantPanel } from "../chat/AssistantPanel";
import { imageLabel } from "../ImagePreview";

import { referenceLabel } from "../references";

import { NotesPanel } from "../NotesPanel";
import { PaperNote } from "../PaperNote";

import { translationFont } from "../appearance";

import type { useChatComposer } from "./useChatComposer";
import type { useReaderPanels } from "./useReaderPanels";
import type { useAnnotationState } from "./useAnnotationState";
import type { useChatSessions } from "./useChatSessions";
import type { useReaderNavigation } from "./useReaderNavigation";
import type { useAnnotationActions } from "./useAnnotationActions";
export function AssistantSidebar({
  chatComposer,
  readerPanels,
  annotationState,
  chatSessions,
  readerNavigation,
  annotationActions,
  theme,
  doc,
  aiModelSaving,
  adapter,
  onSettings,
  active,
}: {
  chatComposer: ReturnType<typeof useChatComposer>;
  readerPanels: ReturnType<typeof useReaderPanels>;
  annotationState: ReturnType<typeof useAnnotationState>;
  chatSessions: ReturnType<typeof useChatSessions>;
  readerNavigation: ReturnType<typeof useReaderNavigation>;
  annotationActions: ReturnType<typeof useAnnotationActions>;
  theme: ReaderTheme;
  doc: ReaderDocument;
  aiModelSaving: boolean;
  adapter: ReaderAdapter | undefined;
  onSettings: () => void;
  active: boolean;
}) {
  const {
    setPreviewImage,
    setImages,
    regenerate,
    send,
    quotes,
    setQuotes,
    images,
    composerKey,
    composeInput,
    prompt,
    setPrompt,
    skill,
    setSkill,
  } = chatComposer;
  const { right, rightTab, setRightTab, setRight } = readerPanels;
  const {
    annotations,
    deleting,
    answering,
    removeAnnotation,
    setExportingNotes,
    notedFigures,
  } = annotationState;
  const {
    sessions,
    currentSession,
    provider,
    sending,
    selectSession,
    refreshSessions,
    sessionError,
    session,
    newChatSession,
    abort,
  } = chatSessions;
  const { visitReference, focusAnnotation } = readerNavigation;
  const { saveAnnotationText, answerQuestion, resolveQuestion, showAnswer } =
    annotationActions;
  const assistantSize = theme.assistantFontScale ?? 1;
  const assistantFamily = theme.assistantFontFamily ?? "sans-serif";
  const imageAttachments = (items: ImageAttachment[], removable = false) => (
    <div className="image-attachments">
      {items.map((image) => (
        <div key={image.id} className="image-attachment">
          <Button
            className="attachment-preview"
            variant="ghost"
            aria-label={`查看附件：${imageLabel(image)}`}
            onClick={() => setPreviewImage(image)}
          >
            <img
              src={blockImageURL(doc.id, image.id)}
              alt={imageLabel(image)}
            />
            <span>{imageLabel(image)}</span>
          </Button>
          {removable && (
            <Button
              className="attachment-remove"
              variant="ghost"
              size="icon-xs"
              aria-label={`移除附件：${imageLabel(image)}`}
              onClick={() =>
                setImages((current) =>
                  current.filter((item) => item.id !== image.id),
                )
              }
            >
              <X />
            </Button>
          )}
        </div>
      ))}
    </div>
  );
  const messages = useSyncExternalStore(
    session.subscribe,
    () => session.getSnapshot().messages,
  );
  return (
    <>
      {" "}
      <aside className="assistant-sidebar" data-open={right} inert={!right}>
        <Tabs
          value={rightTab}
          onValueChange={(value) => setRightTab(String(value))}
          className="h-full gap-0"
        >
          <TabsList className="panel-tabs">
            <TabsTrigger value="ai">
              <Sparkles className="size-3.5" />
              Agent
            </TabsTrigger>
            <TabsTrigger value="notes">
              <StickyNote className="size-3.5" />
              批注<small>{annotations.length || ""}</small>
            </TabsTrigger>
            <TabsTrigger value="paper-note">
              <BookOpen className="size-3.5" />
              笔记
            </TabsTrigger>
          </TabsList>
          <TabsContent
            value="ai"
            className="ai-panel"
            style={
              {
                "--assistant-font-scale": assistantSize,
                // Unset variables leave the interface font and weight.
                ...(assistantFamily !== "sans-serif" && {
                  "--assistant-font-family": translationFont(assistantFamily),
                }),
                ...(theme.assistantFontWeight === "bold" && {
                  "--assistant-font-weight": 600,
                }),
              } as CSSProperties
            }
          >
            <SessionPicker
              documentId={doc.id}
              sessions={sessions}
              current={currentSession}
              provider={provider}
              running={sending}
              onChange={selectSession}
              onRefresh={refreshSessions}
            />
            {sessionError && (
              <div className="px-3 py-2 text-sm text-destructive" role="alert">
                {sessionError}
                <Button
                  variant="link"
                  size="sm"
                  onClick={() =>
                    void refreshSessions().catch((error) =>
                      toast.error(error.message),
                    )
                  }
                >
                  重试
                </Button>
              </div>
            )}
            <AssistantPanel
              key={currentSession?.id ?? doc.id}
              session={session}
              onRegenerate={() => void regenerate()}
              regenerateDisabled={aiModelSaving || sending}
              renderAnswer={(message, content) => (
                <SourceReferences
                  key={message.id}
                  message={message}
                  adapter={adapter}
                  onNavigate={visitReference}
                >
                  {content}
                </SourceReferences>
              )}
              renderPendingAnswer={(answer, content) => (
                <LiveSourceReferences
                  documentId={doc.id}
                  sessionId={session.sessionId}
                  sources={answer.readSources}
                  adapter={adapter}
                  onNavigate={visitReference}
                >
                  {content}
                </LiveSourceReferences>
              )}
              empty={
                <div className="chat-empty">
                  <Button
                    variant="outline"
                    className="suggestion"
                    disabled={!adapter}
                    onClick={() =>
                      void send("总结一下这一页讲了什么。", [], true)
                    }
                  >
                    <BookOpen />
                    总结当前页面
                    <ArrowLeft className="ml-auto rotate-180" />
                  </Button>
                  <Button
                    variant="outline"
                    className="suggestion"
                    disabled={!adapter}
                    onClick={() =>
                      void send(
                        "这一段有哪些关键概念？帮我解释一下。",
                        [],
                        true,
                      )
                    }
                  >
                    <MessageSquare />
                    解释核心概念
                    <ArrowLeft className="ml-auto rotate-180" />
                  </Button>
                  <CustomPrompts
                    disabled={!adapter || sending || aiModelSaving}
                    onSend={(prompt) => void send(prompt, [], true)}
                  />
                </div>
              }
              extras={(message) => (
                <>
                  {!!message.attachments?.length &&
                    imageAttachments(message.attachments)}
                </>
              )}
              references={(message) => (
                <>
                  {message.readingLocation && (
                    <span
                      className="chat-reading-location"
                      title="提问时的阅读位置"
                    >
                      <BookOpen size={12} aria-hidden="true" />
                      {referenceLabel(message.readingLocation)}
                    </span>
                  )}
                  <SourceReferences
                    message={message}
                    adapter={adapter}
                    onNavigate={visitReference}
                  />
                </>
              )}
            />
            <div className="chat-compose">
              {quotes.length > 0 && (
                <div className="quote-chips">
                  {quotes.map((q, i) => (
                    <div key={i}>
                      <Quote size={12} />
                      <span>{q.text}</span>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label="移除引用"
                        onClick={() =>
                          setQuotes((items) => items.filter((_, j) => j !== i))
                        }
                      >
                        <X />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
              {!!images.length && imageAttachments(images, true)}
              <ChatCommandInput
                key={composerKey}
                documentId={doc.id}
                sessionId={currentSession?.id}
                inputRef={composeInput}
                value={prompt}
                onChange={setPrompt}
                skill={skill}
                onSkillChange={setSkill}
                onNew={() => void newChatSession()}
                onExit={() => setRight(false)}
                onSend={() => {
                  if (adapter && !sending) void send();
                }}
              />
              <div className="compose-footer">
                <ModelSelector
                  key={provider}
                  disabled={sending || !currentSession}
                  onSettings={onSettings}
                />
                {sending ? (
                  <Button
                    size="icon-sm"
                    variant="secondary"
                    aria-label="停止回答"
                    onClick={() => {
                      abort.current?.abort();
                      session.cancel();
                    }}
                  >
                    <Square className="size-3" />
                  </Button>
                ) : (
                  <Button
                    size="icon-sm"
                    aria-label="发送问题"
                    disabled={
                      !adapter ||
                      aiModelSaving ||
                      !provider ||
                      (!prompt.trim() && !images.length)
                    }
                    onClick={() => void send()}
                  >
                    <Send className="size-3.5" />
                  </Button>
                )}
              </div>
            </div>
          </TabsContent>
          <TabsContent value="notes" className="notes-panel">
            <NotesPanel
              document={doc}
              annotations={annotations}
              messages={messages}
              deleting={deleting}
              answering={answering}
              onGo={focusAnnotation}
              onDelete={(id) => void removeAnnotation(id)}
              onSave={saveAnnotationText}
              onAnswer={(a) => void answerQuestion(a)}
              onResolve={(a, resolved) => void resolveQuestion(a, resolved)}
              onShowAnswer={showAnswer}
              onExport={() => setExportingNotes(true)}
              figures={notedFigures}
            />
          </TabsContent>
          <TabsContent
            value="paper-note"
            keepMounted
            className="paper-note-panel"
          >
            <PaperNote
              key={doc.id}
              documentId={doc.id}
              annotations={annotations}
              active={active && rightTab === "paper-note"}
            />
          </TabsContent>
        </Tabs>
      </aside>
    </>
  );
}
