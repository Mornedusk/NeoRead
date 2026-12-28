import type { ChatStreamEvent } from "@neoread/api";
import type {
  ChatRun,
  ToolActivity,
  WorkTimelinePart,
  DocumentLocation,
  ImageAttachment,
  SourceReference,
} from "@neoread/core";
export type ChatInput = {
  skill?: string;
  /** Stable identity of the question across explicit regeneration attempts. */
  userMessageId?: string;
  readingLocation?: DocumentLocation;
  provider: string;
  bindingVersion?: string;
  prompt: string;
  context: string;
  references: SourceReference[];
  attachments: ImageAttachment[];
};

/**
 * Passages the current attempt of an unsaved answer has actually read. `keys`
 * keeps its identity until it changes, so renderers can memoize on it.
 */
export type LiveReadSources = {
  runId: string;
  attemptId: string;
  keys: readonly string[];
};
type LiveWorkPart = WorkTimelinePart | { kind: "draft"; text: string };

export type PendingAnswer = {
  tools?: ToolActivity[];
  workTimeline?: LiveWorkPart[];
  reasoning?: string;
  draft?: string;
  key: string;
  content: string;
  phase:
    | "generating"
    | "syncing"
    | "saved"
    | "incomplete"
    | "unconfirmed"
    | "cancelled";
  notice: string;
  activity?: Extract<ChatStreamEvent, { event: "activity" }>["data"];
  fallback: string;
  input: ChatInput & { userMessageId: string };
  separateWorkBlock?: boolean;
  savedId?: string;
  error?: string;
  regenerationBlocked?: boolean;
  run?: ChatRun;
  reconnectable?: boolean;
  runStatusUnconfirmed?: boolean;
  readSources?: LiveReadSources;
  retiredAttempts?: readonly string[];
  controller: AbortController;
};

export function finishAttempt(
  answer: PendingAnswer,
  phase: Exclude<PendingAnswer["phase"], "generating">,
  notice: string,
  error = answer.error,
): PendingAnswer {
  const status =
    phase === "cancelled"
      ? "cancelled"
      : phase === "saved" || phase === "syncing"
        ? "completed"
        : "failed";
  return {
    ...answer,
    phase,
    notice,
    error,
    activity: undefined,
    reconnectable: false,
    readSources: undefined,
    retiredAttempts: undefined,
    tools: answer.tools?.map((tool) =>
      tool.status === "running" ? { ...tool, status } : tool,
    ),
  };
}

function retireSources(answer: PendingAnswer) {
  return answer.readSources
    ? [...(answer.retiredAttempts ?? []), answer.readSources.attemptId]
    : answer.retiredAttempts;
}

export function reduceAttempt(
  answer: PendingAnswer,
  event: ChatStreamEvent,
): PendingAnswer {
  if (answer.phase !== "generating") return answer;
  const parts = answer.workTimeline;
  switch (event.event) {
    case "read_sources": {
      const { runId, attemptId, keys } = event.data;
      const current = answer.readSources;
      if (
        answer.retiredAttempts?.includes(attemptId) ||
        (answer.run && answer.run.id !== runId) ||
        (current && current.runId !== runId)
      )
        return answer;
      const previous =
        current?.attemptId === attemptId ? current.keys : undefined;
      const merged = new Set([...(previous ?? []), ...keys]);
      if (previous?.length === merged.size) return answer;
      return {
        ...answer,
        retiredAttempts: previous
          ? answer.retiredAttempts
          : retireSources(answer),
        readSources: { runId, attemptId, keys: [...merged] },
      };
    }
    case "tool": {
      const tools = [...(answer.tools ?? [])];
      const index = tools.findIndex((tool) => tool.id === event.data.id);
      tools[index < 0 ? tools.length : index] = event.data;
      if (
        index < 0 &&
        parts &&
        !parts.some(
          (part) => part.kind === "tool" && part.toolId === event.data.id,
        )
      )
        return {
          ...answer,
          tools,
          workTimeline: [...parts, { kind: "tool", toolId: event.data.id }],
        };
      return { ...answer, tools };
    }
    case "draft":
    case "reasoning": {
      if (event.event === "draft" && event.data.reset) {
        const { keep } = event.data;
        return {
          ...answer,
          draft: "",
          separateWorkBlock: true,
          workTimeline: parts?.flatMap<LiveWorkPart>((part) =>
            part.kind !== "draft"
              ? [part]
              : keep && part.text.trim()
                ? [{ kind: "commentary", text: part.text }]
                : [],
          ),
        };
      }
      const { text } = event.data;
      if (!text) return answer;
      const next = {
        ...answer,
        notice: "",
        activity: undefined,
        separateWorkBlock: false,
      };
      if (event.event === "draft") next.draft = (answer.draft ?? "") + text;
      else if (!parts) next.reasoning = (answer.reasoning ?? "") + text;
      if (parts) {
        const last = parts.at(-1);
        next.workTimeline =
          !answer.separateWorkBlock && last?.kind === event.event
            ? [
                ...parts.slice(0, -1),
                { kind: event.event, text: last.text + text },
              ]
            : [...parts, { kind: event.event, text }];
      }
      return next;
    }
    case "delta":
      return {
        ...answer,
        notice: "",
        activity: undefined,
        draft: "",
        content: answer.content + event.data.text,
        workTimeline: answer.draft
          ? parts?.filter((part) => part.kind !== "draft")
          : parts,
      };
    case "status":
      return {
        ...answer,
        activity: undefined,
        notice:
          event.data.status === "reading-image"
            ? "正在阅读图片…"
            : "正在阅读上下文…",
        ...(event.data.workTimeline && {
          workTimeline: event.data.workTimeline,
          separateWorkBlock: true,
        }),
      };
    case "fallback":
      if (answer.content || answer.draft)
        return finishAttempt(
          answer,
          "incomplete",
          "回答中断，正在确认状态…",
          "已有部分回答，无法切换模型",
        );
      return {
        ...answer,
        activity: undefined,
        readSources: undefined,
        retiredAttempts: retireSources(answer),
        fallback: event.data.message,
      };
    case "activity":
      return { ...answer, activity: event.data, notice: event.data.message };
    case "error":
      return finishAttempt(
        answer,
        "incomplete",
        "回答中断，正在检查可继续的进度…",
        event.data.error,
      );
    case "done":
      return finishAttempt(answer, "syncing", "回答已保存，正在同步…");
    default:
      return answer;
  }
}
