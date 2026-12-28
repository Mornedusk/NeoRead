import {
  LibraryResourceScope,
  withEarlierResources,
} from "./LibraryResourceLinks";
import { ToolActivities } from "./ToolActivities";
import { useSyncExternalStore, type ReactNode } from "react";
import { ArrowDown, BookOpen } from "lucide-react";
import { Spinner } from "@neoread/ui/components/spinner";
import type { Message, ToolActivity } from "@neoread/core";
import { Button } from "@neoread/ui/components/button";
import { Badge } from "@neoread/ui/components/badge";
import { ScrollArea } from "@neoread/ui/components/scroll-area";
import {
  Trace,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@neoread/ui/components/trace";
import {
  ChatSession,
  chatRetryAction,
  type ChatSnapshot,
  type PendingAnswer,
} from "./chat-session";
import { AnswerActions } from "./AnswerActions";
import { LazyMessageMarkdown } from "./LazyMessageMarkdown";
import { useChatScroll } from "./useChatScroll";
type ChatRow = {
  key: string;
  message?: Message;
  pending?: PendingAnswer;
} & (
  | { kind: "saved" | "archived"; action?: never }
  | {
      kind: "current";
      action?: {
        type: "sync" | "regenerate" | "reconnect";
        userMessageId: string;
      };
    }
);

export function chatRows(state: ChatSnapshot): ChatRow[] {
  const { pending } = state;
  const retry = chatRetryAction(state);
  const rows: ChatRow[] = [];
  const answers = new Map(
    state.archived.map((answer) => [answer.input.userMessageId, answer]),
  );
  if (pending && !pending.savedId)
    answers.set(pending.input.userMessageId, pending);
  function append(answer: PendingAnswer) {
    const {
      key,
      input: { userMessageId },
    } = answer;
    answers.delete(userMessageId);
    if (answer === pending)
      rows.push({
        kind: "current",
        key,
        pending: answer,
        action:
          retry && retry !== "reload"
            ? { type: retry, userMessageId }
            : undefined,
      });
    else rows.push({ kind: "archived", key, pending: answer });
  }
  for (const [i, message] of state.messages.entries()) {
    const answer = message.role === "user" && answers.get(message.id);
    rows.push({
      kind: "saved",
      key: answer
        ? answer.key + "-user"
        : state.messageKeys[message.id] || message.id,
      message,
      pending: pending?.savedId === message.id ? pending : undefined,
    });
    if (answer) {
      if (answer !== pending && state.messages[i + 1]?.role === "assistant")
        answers.delete(message.id);
      else append(answer);
    }
  }
  for (const answer of answers.values()) {
    const { input } = answer;
    rows.push({
      kind: "saved",
      key: answer.key + "-user",
      message: {
        id: input.userMessageId,
        documentId: "",
        role: "user",
        content: input.prompt,
        skill: input.skill,
        context: input.context,
        readingLocation: input.readingLocation,
        references: input.references,
        attachments: input.attachments,
        createdAt: "",
      },
    });
    append(answer);
  }
  return rows;
}
export function AssistantPanel({
  session,
  empty,
  extras,
  references,
  onRegenerate,
  regenerateDisabled = false,
  renderAnswer = (_message, content) => content,
  renderPendingAnswer = (_answer, content) => content,
}: {
  session: ChatSession;
  empty: ReactNode;
  extras: (message: Message) => ReactNode;
  references: (message: Message) => ReactNode;
  onRegenerate: (userMessageId: string) => void;
  regenerateDisabled?: boolean;
  renderAnswer?: (message: Message, content: ReactNode) => ReactNode;
  /**
   * Wraps the current unsaved answer from its first render until it is saved,
   * so the streaming renderer never remounts when read sources arrive.
   */
  renderPendingAnswer?: (
    answer: PendingAnswer,
    content: ReactNode,
  ) => ReactNode;
}) {
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const scroll = useChatScroll(state.pending?.key);
  const pending = state.pending;

  // Rows render in order, so each answer also sees earlier turns' resources.
  let resourceTools: ToolActivity[] = [];
  return (
    <div className="chat-thread">
      <ScrollArea className="chat-scroll" viewportRef={scroll.viewportRef}>
        <div className="chat-messages" ref={scroll.contentRef}>
          {!state.loaded && (
            <p className="chat-status">{state.loadError || "正在加载对话…"}</p>
          )}
          {!state.messages.length && !pending && state.loaded && empty}
          {chatRows(state).map(
            ({ key, message, pending: answer, kind, action }) => {
              const regenerable = action?.type === "regenerate";
              const assistant = answer || message?.role === "assistant",
                content = answer
                  ? answer.content + (answer.draft || "")
                  : (message?.content ?? "");
              // Reasoning of only line breaks has nothing to show.
              const reasoning = (
                answer?.reasoning ??
                message?.reasoning ??
                ""
              ).trim();
              const tools = answer?.tools ?? message?.tools;
              resourceTools = withEarlierResources(resourceTools, tools);
              const scopedTools = resourceTools;
              const timeline =
                answer?.workTimeline?.filter((part) => part.kind !== "draft") ??
                message?.workTimeline;
              const waiting =
                answer?.phase === "generating" &&
                !content &&
                !reasoning &&
                !timeline?.some(
                  (part) => part.kind === "reasoning" && !!part.text.trim(),
                ) &&
                !tools?.some((tool) => tool.status === "running");
              const timestamp = message?.createdAt
                ? new Date(message.createdAt)
                : undefined;
              const markdown = (
                <LibraryResourceScope tools={scopedTools}>
                  <LazyMessageMarkdown
                    content={content}
                    generating={answer?.phase === "generating"}
                  />
                </LibraryResourceScope>
              );
              return (
                <div
                  key={key}
                  data-message-id={message?.id}
                  className={`chat-message ${assistant ? "assistant" : "user"}`}
                >
                  <ToolActivities
                    tools={tools}
                    sources={message?.webSources}
                    timeline={timeline}
                    thinking={
                      assistant && !timeline && reasoning
                        ? {
                            text: reasoning,
                            active: answer?.phase === "generating" && !content,
                            incomplete:
                              !!answer &&
                              [
                                "incomplete",
                                "unconfirmed",
                                "cancelled",
                              ].includes(answer.phase),
                          }
                        : undefined
                    }
                  />
                  {(waiting || answer?.activity) && (
                    <Trace className="mb-2" role="status">
                      <TraceLine status="running">
                        <TraceIcon>
                          {answer.activity ? (
                            <BookOpen size={16} strokeWidth={1.5} />
                          ) : (
                            <Spinner size={16} />
                          )}
                        </TraceIcon>
                        <TraceTitle title={answer.notice}>
                          {answer.notice || "正在等待回答…"}
                        </TraceTitle>
                      </TraceLine>
                    </Trace>
                  )}
                  {assistant ? (
                    message ? (
                      renderAnswer(message, markdown)
                    ) : answer && kind === "current" ? (
                      renderPendingAnswer(answer, markdown)
                    ) : (
                      markdown
                    )
                  ) : (
                    <>
                      {message && references(message)}
                      {message?.skill && (
                        <Badge
                          variant="secondary"
                          className="mb-1 max-w-full bg-background"
                        >
                          <span className="truncate">/{message.skill}</span>
                        </Badge>
                      )}
                      <div className="chat-question">{content}</div>
                    </>
                  )}
                  {answer?.fallback && (
                    <p className="chat-status">{answer.fallback}</p>
                  )}
                  {answer?.notice &&
                    !waiting &&
                    !answer.activity &&
                    !regenerable && (
                      <p role="status" className="chat-status">
                        {answer.notice}
                      </p>
                    )}
                  {assistant && (!!content || (answer && regenerable)) && (
                    <AnswerActions
                      content={content}
                      timestamp={timestamp}
                      onRegenerate={
                        regenerable
                          ? () => onRegenerate(action.userMessageId)
                          : undefined
                      }
                      regenerateDisabled={state.busy || regenerateDisabled}
                      status={answer && regenerable ? answer.notice : undefined}
                    />
                  )}
                  {action && !regenerable && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={state.busy}
                      onClick={() => {
                        if (action.type === "reconnect")
                          void session.reconnect(action.userMessageId);
                        else void session.retrySync(action.userMessageId);
                      }}
                    >
                      {action.type === "reconnect" ? "重新连接" : "恢复回答"}
                    </Button>
                  )}
                  {message && extras(message)}
                </div>
              );
            },
          )}
          {state.loadError && (
            <Button
              variant="ghost"
              size="sm"
              disabled={state.busy}
              onClick={() => void session.load()}
            >
              重新加载
            </Button>
          )}
        </div>
      </ScrollArea>
      {!scroll.following && (
        <Button
          className="chat-follow"
          variant="outline"
          size="icon"
          aria-label="回到底部"
          title="回到底部"
          onClick={scroll.bottom}
        >
          <ArrowDown aria-hidden="true" />
        </Button>
      )}
    </div>
  );
}
