import { parseEventData, readSSE, SSEProtocolError } from "./sse-stream";
// This stream contains revision tokens only, never publication text.
export async function consumeAnnotationStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onRevision: (revision: string) => void,
) {
  for await (const { event, data } of readSSE(
    body,
    signal,
    4096,
    (reason) => new SSEProtocolError("批注事件" + reason),
  )) {
    if (event !== "revision") throw new SSEProtocolError("批注事件格式无效");
    const revision: unknown = parseEventData(data, "批注事件格式无效");
    if (typeof revision !== "string" || !/^[a-f0-9]{32}$/.test(revision))
      throw new SSEProtocolError("批注版本无效");
    onRevision(revision);
  }
  throw new Error("批注连接中断");
}
