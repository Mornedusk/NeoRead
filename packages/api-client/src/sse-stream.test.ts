import { describe, expect, it, vi } from "vitest";
import { consumeAnnotationStream } from "./annotation-stream";
import { consumeChatStream } from "./chat-stream";
import { consumeTranslationStream } from "./translation-stream";
import { readSSE } from "./sse-stream";

const revision = "a".repeat(32);
const block = {
  blockId: "1",
  sourceHash: "h",
  status: "complete",
  sentences: [{ source: "原文", target: "中文" }],
};
const encode = (s: string) => new TextEncoder().encode(s);
function stream(bytes: Uint8Array, split = false) {
  return new ReadableStream<Uint8Array>({
    start(c) {
      if (split) for (const b of bytes) c.enqueue(Uint8Array.of(b));
      else c.enqueue(bytes);
      c.close();
    },
  });
}
describe.each([
  {
    name: "chat",
    consume: consumeChatStream,
    event: "done",
    parts: ['{"ok":', "true}"],
    expected: { event: "done", data: { ok: true } },
    limit: 16 * 1024 * 1024,
  },
  {
    name: "annotation",
    consume: consumeAnnotationStream,
    event: "revision",
    parts: ["", JSON.stringify(revision)],
    expected: revision,
    limit: 4096,
  },
  {
    name: "translation",
    consume: consumeTranslationStream,
    event: "snapshot",
    parts: ["[", JSON.stringify(block) + "]"],
    expected: { event: "snapshot", data: [block] },
    limit: 64 * 1024 * 1024,
  },
])("$name SSE", ({ consume, event, parts, expected, limit }) => {
  const wire = [
    ": 心跳",
    "",
    ": 中文",
    "event:" + event,
    ...parts.map((p) => "data: " + p),
    "",
    "",
  ].join("\n");
  it.each(["\n", "\r", "\r\n"])(
    "handles one byte chunks with %j",
    async (sep) => {
      const body = stream(encode(wire.replaceAll("\n", sep)), true);
      const onEvent = vi.fn();
      const run = consume(body, new AbortController().signal, onEvent);
      if (event === "done") await run;
      else await expect(run).rejects.toThrow("连接中断");
      expect(onEvent.mock.calls).toEqual([[expected]]);
      expect(body.locked).toBe(false);
    },
  );
  it("rejects an oversized complete frame before dispatch", async () => {
    const body = stream(
      encode(wire.replace(": 中文", ":" + "x".repeat(limit))),
    );
    const onEvent = vi.fn();
    await expect(
      consume(body, new AbortController().signal, onEvent),
    ).rejects.toThrow("超出大小限制");
    expect(onEvent).not.toHaveBeenCalled();
    expect(body.locked).toBe(false);
  });
  it("rejects incomplete frames on EOF", async () => {
    const body = stream(encode(wire.slice(0, -1)));
    const onEvent = vi.fn();
    await expect(
      consume(body, new AbortController().signal, onEvent),
    ).rejects.toThrow("连接中断");
    expect(onEvent).not.toHaveBeenCalled();
    expect(body.locked).toBe(false);
  });
  it("rejects truncated UTF-8", async () => {
    const body = stream(Uint8Array.of(0xe4, 0xb8));
    await expect(
      consume(body, new AbortController().signal, vi.fn()),
    ).rejects.toThrow("编码无效");
    expect(body.locked).toBe(false);
  });
  it("cancels a pending read", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    const controller = new AbortController();
    const run = consume(body, controller.signal, vi.fn());
    controller.abort();
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
  });
});
it("joins data with a newline and resets the budget per frame", async () => {
  const body = stream(encode("data: a\ndata: b\n\ndata: c\ndata: d\n\n"));
  const frames = [];
  for await (const frame of readSSE(
    body,
    new AbortController().signal,
    17,
    Error,
  ))
    frames.push(frame.data);
  expect(frames).toEqual(["a\nb", "c\nd"]);
});
