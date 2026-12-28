import { parseSSEFrame, readSSE, type SSEFrame } from "./sse-stream";
import type { ToolActivity, WorkTimelinePart } from "@neoread/core";
/** Decoded frozen wire contract. No provider-native events enter the renderer. */
export type ChatStreamEvent =
  | { event: "tool"; data: ToolActivity }
  | {
      event: "read_sources";
      data: { runId: string; attemptId: string; keys: string[] };
    }
  | {
      event: "activity";
      data: {
        phase: "indexing" | "reading" | "writing";
        message: string;
        tool?: string;
      };
    }
  | {
      event: "status";
      data: {
        status: "reading" | "reading-image";
        workTimeline?: WorkTimelinePart[];
      };
    }
  | { event: "delta"; data: { text: string } }
  | { event: "reasoning"; data: { text: string } }
  | { event: "draft"; data: { text: string; reset: boolean; keep?: boolean } }
  | { event: "fallback"; data: { message: string } }
  | { event: "error"; data: { error: string } }
  | { event: "done"; data: { ok: true } };
export class ChatStreamError extends Error {
  constructor(
    message: string,
    public readonly kind: "protocol" | "unconfirmed" | "provider",
  ) {
    super(message);
  }
}
const known = new Set([
  "status",
  "activity",
  "tool",
  "read_sources",
  "delta",
  "reasoning",
  "draft",
  "fallback",
  "error",
  "done",
]);
/** Decode one stored wire frame during replay. */
export function decodeFrame(frame: string) {
  const parsed = parseSSEFrame(frame);
  return parsed && decodeChatEvent(parsed);
}
function decodeChatEvent({
  event,
  data,
}: SSEFrame): ChatStreamEvent | undefined {
  if (!known.has(event)) return;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new ChatStreamError("AI 事件格式无效，完成状态未确认", "protocol");
  }
  if (!parsed || typeof parsed !== "object")
    throw new ChatStreamError("AI 事件数据无效", "protocol");
  if (event === "read_sources") {
    const { runId, attemptId, keys } = parsed;
    if (
      typeof runId !== "string" ||
      !runId ||
      typeof attemptId !== "string" ||
      !attemptId ||
      !Array.isArray(keys) ||
      !keys.every(
        (key): key is string => typeof key === "string" && key.length > 0,
      )
    )
      throw new ChatStreamError("原文来源事件字段无效", "protocol");
    return { event, data: { runId, attemptId, keys } };
  }
  const resources = parsed.resources;
  const valid =
    event === "tool"
      ? typeof parsed.id === "string" &&
        parsed.id.length <= 160 &&
        ["search", "web", "tool"].includes(String(parsed.kind)) &&
        typeof parsed.tool === "string" &&
        typeof parsed.title === "string" &&
        [
          "running",
          "completed",
          "failed",
          "cancelled",
          "unavailable",
          "deferred",
        ].includes(String(parsed.status)) &&
        typeof parsed.startedAt === "string" &&
        ["target", "url", "detail", "finishedAt"].every(
          (k) => parsed[k] === undefined || typeof parsed[k] === "string",
        ) &&
        (resources === undefined ||
          (Array.isArray(resources) &&
            resources.every(
              (item) =>
                item &&
                typeof item.id === "string" &&
                /^R[1-9][0-9]*$/.test(item.id) &&
                typeof item.documentId === "string" &&
                typeof item.title === "string" &&
                (item.kind === "document" ||
                  (item.kind === "annotation" &&
                    typeof item.annotationId === "string") ||
                  (item.kind === "passage" &&
                    typeof item.blockId === "string" &&
                    typeof item.contentHash === "string" &&
                    (typeof item.href === "string" ||
                      Number.isInteger(item.page)))),
            )))
      : event === "activity"
        ? ["indexing", "reading", "writing"].includes(String(parsed.phase)) &&
          typeof parsed.message === "string" &&
          (parsed.tool === undefined || typeof parsed.tool === "string")
        : event === "draft"
          ? typeof parsed.text === "string" &&
            typeof parsed.reset === "boolean" &&
            (parsed.keep === undefined ||
              (parsed.reset === true && typeof parsed.keep === "boolean"))
          : event === "delta" || event === "reasoning"
            ? typeof parsed.text === "string"
            : event === "fallback"
              ? typeof parsed.message === "string"
              : event === "error"
                ? typeof parsed.error === "string"
                : event === "done"
                  ? parsed.ok === true
                  : (parsed.status === "reading" ||
                      parsed.status === "reading-image") &&
                    (parsed.workTimeline === undefined ||
                      (Array.isArray(parsed.workTimeline) &&
                        parsed.workTimeline.every(
                          (part) =>
                            part &&
                            typeof part === "object" &&
                            (part.kind === "tool"
                              ? typeof part.toolId === "string"
                              : (part.kind === "reasoning" ||
                                  part.kind === "commentary") &&
                                typeof part.text === "string"),
                        )));
  if (!valid)
    throw new ChatStreamError("AI 事件字段无效，完成状态未确认", "protocol");
  return { event, data: parsed } as ChatStreamEvent;
}
export async function consumeChatStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onEvent: (event: ChatStreamEvent) => void,
) {
  for await (const frame of readSSE(
    body,
    signal,
    16 * 1024 * 1024,
    (reason) => new ChatStreamError("AI 事件" + reason, "protocol"),
  )) {
    const event = decodeChatEvent(frame);
    if (!event) continue;
    onEvent(event);
    if (event.event === "error")
      throw new ChatStreamError(event.data.error, "provider");
    if (event.event === "done") return;
  }
  throw new ChatStreamError("AI 连接中断，完成状态未确认", "unconfirmed");
}
