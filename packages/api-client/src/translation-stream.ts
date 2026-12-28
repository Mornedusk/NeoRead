import { parseEventData, readSSE, SSEProtocolError } from "./sse-stream";
import type { TranslationBlock } from "@neoread/core";

export type TranslationEvent =
  | { event: "snapshot"; data: TranslationBlock[] }
  | { event: "translation"; data: TranslationBlock };
function isBlock(value: unknown): value is TranslationBlock {
  if (!value || typeof value !== "object") return false;
  const b = value as TranslationBlock;
  return (
    typeof b.blockId === "string" &&
    typeof b.sourceHash === "string" &&
    ["idle", "pending", "running", "complete", "failed"].includes(b.status) &&
    Array.isArray(b.sentences) &&
    b.sentences.every(
      (s) => s && typeof s.source === "string" && typeof s.target === "string",
    )
  );
}
// Dispatch every complete SSE frame while the connection is still open.
export async function consumeTranslationStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onEvent: (event: TranslationEvent) => void,
) {
  for await (const { event, data } of readSSE(
    body,
    signal,
    64 * 1024 * 1024,
    (reason) => new SSEProtocolError("译文事件" + reason),
  )) {
    if (!event) continue;
    const value: unknown = parseEventData(data, "译文事件格式无效");
    if (event === "error") throw new Error("译文订阅不可用，请重新打开文档");
    if (event === "snapshot" && Array.isArray(value) && value.every(isBlock))
      onEvent({ event, data: value });
    else if (event === "translation" && isBlock(value))
      onEvent({ event, data: value });
    else throw new SSEProtocolError("译文事件格式无效");
  }
  throw new Error("译文连接中断，正在重新连接…");
}
