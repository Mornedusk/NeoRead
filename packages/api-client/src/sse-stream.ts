export class SSEProtocolError extends Error {}

export function parseEventData(data: string, message: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    throw new SSEProtocolError(message);
  }
}

export interface SSEFrame {
  event: string;
  data: string;
}

export function parseSSEFrame(frame: string): SSEFrame | undefined {
  let event = "";
  const data: string[] = [];
  for (const line of frame.split("\n")) {
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const content = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "event") event = content;
    if (field === "data") data.push(content);
  }
  if (event || data.length) return { event, data: data.join("\n") };
}

// CR and LF cannot occur inside a UTF-8 continuation sequence. Count bytes
// before decoding, including comments. A CRLF counts as one delimiter.
export async function* readSSE(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  maxBytes: number,
  protocolError: (reason: string) => Error,
): AsyncGenerator<SSEFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", abort, { once: true });
  let size = 0,
    line = "",
    frame = "",
    cr = false;

  function append(bytes: Uint8Array, endLine: boolean) {
    size += bytes.length;
    if (size > maxBytes) throw protocolError("超出大小限制");
    try {
      const text = decoder.decode(bytes, { stream: true });
      line += endLine ? text.slice(0, -1) : text;
    } catch {
      throw protocolError("编码无效");
    }
  }
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) {
        try {
          decoder.decode();
        } catch {
          throw protocolError("编码无效");
        }
        return;
      }
      let start = 0;
      for (let i = 0; i < value.length; i++) {
        const byte = value[i];
        if (cr) {
          cr = false;
          if (byte === 10) {
            start = i + 1;
            continue;
          }
        }
        if (byte !== 10 && byte !== 13) continue;
        cr = byte === 13;
        append(value.subarray(start, i + 1), true);
        start = i + 1;
        if (line) {
          frame += line + "\n";
          line = "";
        } else {
          const parsed = parseSSEFrame(frame);
          frame = "";
          size = 0;
          if (parsed) {
            yield parsed;
            signal.throwIfAborted();
          }
        }
      }
      if (start < value.length) append(value.subarray(start), false);
    }
  } finally {
    signal.removeEventListener("abort", abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
