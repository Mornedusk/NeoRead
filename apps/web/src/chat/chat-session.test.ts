import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { ChatRun, Message } from "@neoread/core";
import type { ChatStreamEvent } from "@neoread/api";
import {
  ChatSession,
  chatRetryAction,
  type ChatInput,
  type ChatTransport,
} from "./chat-session";
const input: ChatInput = {
  provider: "codex",
  prompt: "question",
  context: "",
  references: [],
  attachments: [],
};
const message = (
  id: string,
  role: "user" | "assistant",
  content: string,
): Message => ({
  id,
  role,
  content,
  documentId: "doc",
  context: "",
  createdAt: "2026-10-05",
});
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function setup(
  messages = vi.fn<ChatTransport["messages"]>().mockResolvedValue([]),
) {
  const wait = deferred<void>();
  let emit!: (event: ChatStreamEvent) => void;
  let signal!: AbortSignal;
  const session = new ChatSession("doc", {
    messages,
    stream: async (_, __, abort, callback) => {
      signal = abort;
      emit = callback;
      await wait.promise;
    },
  });
  return {
    session,
    messages,
    wait,
    emit: (event: ChatStreamEvent) => emit(event),
    signal: () => signal,
  };
}
beforeEach(() => {
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) =>
    setTimeout(callback, 0),
  );
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
});
afterEach(() => vi.unstubAllGlobals());
describe("chat request lifecycle", () => {
  it("regenerates a failed question with the current provider and replaces all partial output", async () => {
    let history: Message[] = [];
    const requests: ChatInput[] = [];
    const stream = vi.fn<ChatTransport["stream"]>(
      async (_, request, _signal, emit) => {
        requests.push(request);
        history = [
          {
            ...message(request.userMessageId!, "user", request.prompt),
            skill: request.skill,
          },
        ];
        if (requests.length === 1) {
          emit({ event: "reasoning", data: { text: "old thinking" } });
          emit({ event: "draft", data: { text: "old draft", reset: false } });
          emit({ event: "error", data: { error: "failed" } });
          return;
        }
        expect(session.getSnapshot().pending).toMatchObject({
          content: "",
          phase: "generating",
        });
        expect(session.getSnapshot().pending?.draft).toBeUndefined();
        expect(session.getSnapshot().pending?.reasoning).toBeUndefined();
        history.push(message("answer", "assistant", "new answer"));
        emit({ event: "delta", data: { text: "new answer" } });
        emit({ event: "done", data: { ok: true } });
      },
    );
    const session = new ChatSession("doc", {
      messages: async () => history,
      stream,
    });
    await session.load();
    const original: ChatInput = {
      ...input,
      context: "original selection",
      skill: "review",
      readingLocation: { type: "pdf", page: 4 },
      attachments: [
        { id: "p4-b1", page: 4, label: "Figure", caption: "original" },
      ],
    };
    await session.send(original);
    await session.regenerate(
      session.getSnapshot().pending!.input.userMessageId,
      "api",
    );
    expect(stream).toHaveBeenCalledTimes(2);
    expect(requests[0].userMessageId).toMatch(/^[a-f0-9]{32}$/);
    expect(requests[1]).toEqual({ ...requests[0], provider: "api" });
    expect(session.getSnapshot()).toMatchObject({
      busy: false,
      archived: [],
      pending: { phase: "saved", content: "new answer" },
    });
    expect(session.getSnapshot().messages).toHaveLength(2);
    session.dispose();
  });
  it("keeps thinking separate through tool activity, final text and history synchronization", async () => {
    const h = setup();
    await h.session.load();
    const send = h.session.send(input);
    h.emit({ event: "reasoning", data: { text: "先查看图片。" } });
    h.emit({
      event: "activity",
      data: {
        phase: "reading",
        tool: "read_pdf_pages",
        message: "正在查看第 2 页图像",
      },
    });
    expect(h.session.getSnapshot().pending?.reasoning).toBe("先查看图片。");
    h.emit({ event: "reasoning", data: { text: "\n\n再核对图例。" } });
    h.emit({ event: "delta", data: { text: "答案" } });
    h.emit({ event: "done", data: { ok: true } });
    const saved = {
      ...message("a", "assistant", "答案"),
      reasoning: "先查看图片。\n\n再核对图例。",
    };
    h.messages.mockResolvedValue([
      message(
        h.session.getSnapshot().pending!.input.userMessageId!,
        "user",
        "question",
      ),
      saved,
    ]);
    h.wait.resolve();
    await send;
    expect(h.session.getSnapshot().pending).toMatchObject({
      content: "答案",
      reasoning: saved.reasoning,
      phase: "saved",
    });
    expect(h.session.getSnapshot().messages[1].reasoning).toBe(saved.reasoning);
  });
  it("retains partial thinking after cancellation and ignores late fragments", async () => {
    const h = setup();
    await h.session.load();
    const send = h.session.send(input);
    h.emit({ event: "reasoning", data: { text: "已收到的思考" } });
    h.session.cancel();
    h.emit({ event: "reasoning", data: { text: "迟到内容" } });
    h.wait.resolve();
    await send;
    expect(h.session.getSnapshot().pending).toMatchObject({
      reasoning: "已收到的思考",
      content: "",
      phase: "cancelled",
    });
  });
  it("keeps Work commentary and thought on either side of a tool while committing the final answer once", async () => {
    const h = setup();
    await h.session.load();
    const send = h.session.send(input);
    h.emit({ event: "status", data: { status: "reading", workTimeline: [] } });
    h.emit({ event: "reasoning", data: { text: "确认材料" } });
    h.emit({ event: "draft", data: { text: "我先检查原文。", reset: false } });
    h.emit({ event: "draft", data: { text: "", reset: true, keep: true } });
    const tool = {
      id: "read",
      kind: "tool",
      title: "读取文件",
      tool: "workspace_read",
      status: "running",
      startedAt: "2026-10-05",
    } as const;
    h.emit({ event: "tool", data: tool });
    h.emit({ event: "reasoning", data: { text: "核对返回的段落" } });
    h.emit({ event: "tool", data: { ...tool, status: "completed" } });
    h.emit({ event: "draft", data: { text: "最终答案", reset: false } });
    h.emit({ event: "delta", data: { text: "最终答案" } });
    const timeline: Message["workTimeline"] = [
      { kind: "reasoning", text: "确认材料" },
      { kind: "commentary", text: "我先检查原文。" },
      { kind: "tool", toolId: "read" },
      { kind: "reasoning", text: "核对返回的段落" },
    ];
    await vi.waitFor(() =>
      expect(h.session.getSnapshot().pending?.workTimeline).toEqual(timeline),
    );
    h.messages.mockResolvedValue([
      message(
        h.session.getSnapshot().pending!.input.userMessageId!,
        "user",
        "question",
      ),
      { ...message("answer", "assistant", "最终答案"), workTimeline: timeline },
    ]);
    h.emit({ event: "done", data: { ok: true } });
    h.wait.resolve();
    await send;
    expect(h.session.getSnapshot().messages[1]).toMatchObject({
      content: "最终答案",
      workTimeline: timeline,
    });
    h.session.dispose();
  });
  it("streams a candidate then commits the answer without duplicate text", async () => {
    const h = setup();
    await h.session.load();
    const send = h.session.send(input);
    h.emit({ event: "draft", data: { text: "准备查找", reset: false } });
    await new Promise((resolve) => setTimeout(resolve, 2));
    expect(h.session.getSnapshot().pending).toMatchObject({
      content: "",
      draft: "准备查找",
    });
    h.emit({ event: "draft", data: { text: "", reset: true } });
    h.emit({ event: "draft", data: { text: "正式", reset: false } });
    h.emit({ event: "draft", data: { text: "答案", reset: false } });
    await new Promise((resolve) => setTimeout(resolve, 2));
    expect(h.session.getSnapshot().pending?.draft).toBe("正式答案");
    h.emit({ event: "delta", data: { text: "正式答案" } });
    h.emit({ event: "done", data: { ok: true } });
    h.messages.mockResolvedValue([
      message(
        h.session.getSnapshot().pending!.input.userMessageId!,
        "user",
        "question",
      ),
      message("a", "assistant", "正式答案"),
    ]);
    h.wait.resolve();
    await send;
    expect(h.session.getSnapshot().pending).toMatchObject({
      content: "正式答案",
      draft: "",
      phase: "saved",
    });
  });

  it("keeps tool activity outside the answer and clears it when final text arrives", async () => {
    const h = setup();
    await h.session.load();
    const send = h.session.send(input);
    h.emit({
      event: "activity",
      data: {
        phase: "reading",
        tool: "read_passage",
        message: "正在查看第 12 页 · 阅读原文与相邻段落",
      },
    });
    expect(h.session.getSnapshot().pending).toMatchObject({
      content: "",
      activity: { tool: "read_passage" },
      notice: expect.stringContaining("第 12 页"),
    });
    h.emit({ event: "delta", data: { text: "最终答案" } });
    h.emit({ event: "done", data: { ok: true } });
    h.wait.resolve();
    await send;
    expect(h.session.getSnapshot().pending?.content).toBe("最终答案");
    expect(h.session.getSnapshot().pending?.activity).toBeUndefined();
  });
  it("retains raw text when done is followed by messages failure; retry replaces, never appends", async () => {
    const h = setup();
    await h.session.load();
    h.messages.mockRejectedValueOnce(new Error("offline"));
    const send = h.session.send(input);
    const beforeDelta = h.session.getSnapshot();
    h.emit({ event: "delta", data: { text: "**answer" } });
    expect(beforeDelta.pending?.content).toBe("");
    h.emit({ event: "done", data: { ok: true } });
    h.emit({ event: "delta", data: { text: "late" } });
    h.wait.resolve();
    await send;
    expect(h.session.getSnapshot().pending).toMatchObject({
      content: "**answer",
      phase: "syncing",
      notice: expect.stringContaining("已保存"),
    });
    h.messages.mockResolvedValue([
      message(
        h.session.getSnapshot().pending!.input.userMessageId!,
        "user",
        "question",
      ),
      message("a", "assistant", "**answer**"),
    ]);
    await h.session.retrySync(
      h.session.getSnapshot().pending!.input.userMessageId,
    );
    expect(h.session.getSnapshot().pending).toMatchObject({
      content: "**answer**",
      phase: "saved",
      savedId: "a",
    });
  });
  it("provider error preserves partial and rejects late terminal/delta", async () => {
    const h = setup();
    await h.session.load();
    const send = h.session.send(input);
    h.emit({ event: "delta", data: { text: "partial" } });
    h.emit({ event: "error", data: { error: "failed" } });
    h.emit({ event: "done", data: { ok: true } });
    h.wait.reject(new Error("failed"));
    await send;
    expect(h.session.getSnapshot().pending).toMatchObject({
      content: "partial",
      phase: "incomplete",
    });
  });
  it("cancel aborts immediately, preserves tail, and reconciles save race", async () => {
    const h = setup();
    await h.session.load();
    const send = h.session.send(input);
    h.emit({ event: "delta", data: { text: "tail" } });
    h.session.cancel();
    expect(h.signal().aborted).toBe(true);
    expect(h.session.getSnapshot().pending?.phase).toBe("cancelled");
    h.emit({ event: "delta", data: { text: "late" } });
    h.messages.mockResolvedValue([
      message(
        h.session.getSnapshot().pending!.input.userMessageId!,
        "user",
        "question",
      ),
      message("a", "assistant", "tail"),
    ]);
    h.wait.reject(new Error("aborted"));
    await send;
    expect(h.session.getSnapshot().pending).toMatchObject({
      content: "tail",
      savedId: "a",
    });
  });
  it("unmount blocks callbacks, finally and stale message queries", async () => {
    const h = setup();
    await h.session.load();
    const query = deferred<Message[]>();
    h.messages.mockReturnValueOnce(query.promise);
    const send = h.session.send(input);
    h.emit({ event: "done", data: { ok: true } });
    h.wait.resolve();
    await Promise.resolve();
    await Promise.resolve();
    h.session.dispose();
    const previous = h.session.getSnapshot();
    h.emit({ event: "delta", data: { text: "late" } });
    query.resolve([message("a", "assistant", "old")]);
    await send;
    expect(h.session.getSnapshot()).toBe(previous);
  });
  it("does not identify an old equal-content answer as this request", async () => {
    const h = setup(
      vi
        .fn<ChatTransport["messages"]>()
        .mockResolvedValue([message("old", "assistant", "answer")]),
    );
    await h.session.load();
    const send = h.session.send(input);
    h.emit({ event: "delta", data: { text: "answer" } });
    h.emit({ event: "done", data: { ok: true } });
    h.wait.resolve();
    await send;
    expect(h.session.getSnapshot().pending?.savedId).toBeUndefined();
    expect(h.session.getSnapshot().pending?.phase).toBe("syncing");
  });
  it("ambiguous concurrent records stay pending, and EOF never implies saved", async () => {
    const h = setup();
    await h.session.load();
    const send = h.session.send(input);
    h.emit({ event: "delta", data: { text: "answer" } });
    h.messages.mockResolvedValue([
      message(
        h.session.getSnapshot().pending!.input.userMessageId!,
        "user",
        "question",
      ),
      message("a", "assistant", "answer"),
      message("b", "assistant", "answer"),
    ]);
    h.wait.resolve();
    await send;
    expect(h.session.getSnapshot().pending).toMatchObject({
      phase: "unconfirmed",
      content: "answer",
    });
  });
  it("serializes requests synchronously and preserves unsaved partial on next request", async () => {
    const h = setup();
    await h.session.load();
    const first = h.session.send(input);
    await h.session.send(input);
    h.emit({ event: "delta", data: { text: "partial" } });
    h.wait.resolve();
    await first;
    await h.session.send(input);
    expect(h.session.getSnapshot().archived[0].content).toBe("partial");
  });
});

describe("independent session lifecycle", () => {
  it("keeps the original stream running while another session loads and cancels", async () => {
    const a = setup(),
      b = setup();
    await a.session.load();
    await b.session.load();
    const first = a.session.send({ ...input, prompt: "alpha" });
    const second = b.session.send({ ...input, prompt: "beta" });
    // No dispose occurs when a view changes its subscription.
    const unsubscribe = a.session.subscribe(() => {});
    unsubscribe();
    b.session.cancel();
    expect(a.session.getSnapshot().busy).toBe(true);
    expect(a.session.getSnapshot().pending?.controller.signal.aborted).toBe(
      false,
    );
    a.wait.resolve();
    b.wait.resolve();
    await Promise.all([first, second]);
  });
  it("reattaches a running thread after reload without posting the question", async () => {
    const wait = deferred<void>();
    const run = {
      id: "run",
      sessionId: "a",
      documentId: "doc",
      userMessageId: "q",
      provider: "api",
      status: "running" as const,
      startedAt: "now",
    };
    const stream = vi.fn<ChatTransport["stream"]>();
    const resume = vi
      .fn<NonNullable<ChatTransport["resume"]>>()
      .mockImplementation(async (_run, _signal, emit) => {
        emit({ event: "draft", data: { text: "restored", reset: false } });
        await wait.promise;
        emit({ event: "done", data: { ok: true } });
      });
    const io: ChatTransport = {
      messages: vi.fn().mockResolvedValue([
        {
          ...message("q", "user", "old question"),
          sessionId: "a",
          skill: "review",
        },
      ]),
      latestRun: vi.fn().mockResolvedValue(run),
      stream,
      resume,
      cancel: vi.fn().mockResolvedValue(undefined),
    };
    const session = new ChatSession("doc", io, "a");
    await session.load();
    expect(stream).not.toHaveBeenCalled();
    expect(resume).toHaveBeenCalledOnce();
    expect(session.getSnapshot().pending?.input.skill).toBe("review");
    expect(session.getSnapshot().busy).toBe(true);
    await vi.waitFor(() =>
      expect(session.getSnapshot().pending?.draft).toBe("restored"),
    );
    session.cancel();
    expect(io.cancel).toHaveBeenCalledOnce();
    expect(session.getSnapshot().pending?.controller.signal.aborted).toBe(true);
    wait.resolve();
    await vi.waitFor(() => expect(session.getSnapshot().busy).toBe(false));
  });
});

it("releases the busy flag when checking an existing run fails before regeneration", async () => {
  const stream = vi.fn<ChatTransport["stream"]>();
  const session = new ChatSession("doc", {
    messages: async () => [message("q", "user", "question")],
    stream,
    latestRun: vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("offline")),
  });
  await session.load();
  await expect(
    session.regenerate(
      session.getSnapshot().pending!.input.userMessageId,
      "api",
    ),
  ).rejects.toThrow("offline");
  expect(session.getSnapshot().busy).toBe(false);
  expect(stream).not.toHaveBeenCalled();
  session.dispose();
});

it("keeps keyed tool steps when answer deltas arrive", async () => {
  const h = setup();
  await h.session.load();
  const sending = h.session.send(input);
  const tool = {
    id: "search",
    kind: "search" as const,
    tool: "web_search",
    title: "搜索网页",
    target: "official docs",
    status: "running" as const,
    startedAt: "2026-10-23T00:00:00Z",
  };
  h.emit({ event: "tool", data: tool });
  h.emit({ event: "tool", data: { ...tool, status: "completed" } });
  h.emit({ event: "delta", data: { text: "Answer" } });
  expect(h.session.getSnapshot().pending?.tools).toEqual([
    { ...tool, status: "completed" },
  ]);
  h.wait.resolve();
  await sending;
});

it("uses persisted completed tool states when history confirms a reply after a stream disconnect", async () => {
  const h = setup();
  await h.session.load();
  const sending = h.session.send(input);
  const tool = {
    id: "read",
    kind: "web" as const,
    tool: "web_fetch",
    title: "读取网页",
    status: "running" as const,
    startedAt: "2026-10-23T00:00:00Z",
  };
  h.emit({ event: "tool", data: tool });
  const question = h.session.getSnapshot().pending!.input;
  const saved = {
    ...message("answer", "assistant", "Saved answer"),
    tools: [{ ...tool, status: "completed" as const }],
  };
  h.messages.mockResolvedValue([
    message(question.userMessageId!, "user", question.prompt),
    saved,
  ]);
  h.wait.resolve();
  await sending;
  expect(h.session.getSnapshot().pending?.phase).toBe("saved");
  expect(h.session.getSnapshot().pending?.tools).toEqual(saved.tools);
});

it("manual reconnect attaches an existing running run without a new generation", async () => {
  let run: ChatRun | undefined;
  let history: Message[] = [];
  const stream = vi.fn<ChatTransport["stream"]>(async (_id, input) => {
    history = [message(input.userMessageId!, "user", input.prompt)];
    run = {
      id: "run",
      documentId: "doc",
      sessionId: "session",
      userMessageId: input.userMessageId!,
      provider: "api",
      status: "running",
      startedAt: "now",
    };
    throw new Error("offline");
  });
  const resume = vi.fn<NonNullable<ChatTransport["resume"]>>(
    async (active, _signal, emit) => {
      history.push(message("answer", "assistant", "same run"));
      run = { ...active, status: "completed" };
      emit({ event: "done", data: { ok: true } });
    },
  );
  const session = new ChatSession("doc", {
    messages: async () => history,
    latestRun: async () => run,
    stream,
    resume,
  });
  await session.load();
  await session.send(input);
  expect(chatRetryAction(session.getSnapshot())).toBe("reconnect");
  await session.reconnect(session.getSnapshot().pending!.input.userMessageId);
  expect(stream).toHaveBeenCalledOnce();
  expect(resume).toHaveBeenCalledOnce();
  expect(session.getSnapshot().pending?.content).toBe("same run");
  session.dispose();
});

it("does not offer regeneration while checkpoint status cannot be confirmed", async () => {
  let history: Message[] = [];
  const stream = vi.fn<ChatTransport["stream"]>(
    async (_id, input, _signal, emit) => {
      history = [message(input.userMessageId!, "user", input.prompt)];
      emit({ event: "error", data: { error: "502" } });
    },
  );
  const latestRun = vi
    .fn<NonNullable<ChatTransport["latestRun"]>>()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValue(new Error("offline"));
  const session = new ChatSession("doc", {
    messages: async () => history,
    latestRun,
    stream,
  });
  await session.load();
  await session.send(input);
  expect(chatRetryAction(session.getSnapshot())).toBe("sync");
  expect(session.getSnapshot().pending?.notice).not.toContain("重新生成");
  session.dispose();
});

it.each(["userMessageId", "documentId", "sessionId"] as const)(
  "refreshes history without resuming or posting on %s mismatch",
  async (field) => {
    const run: ChatRun = {
      id: "run",
      documentId: "doc",
      sessionId: "s",
      userMessageId: "q",
      provider: "api",
      status: "running",
      startedAt: "now",
    };
    const messages = vi
      .fn()
      .mockResolvedValue([
        { ...message("q", "user", "question"), sessionId: "s" },
      ]);
    const stream = vi.fn(),
      resume = vi.fn();
    const session = new ChatSession(
      "doc",
      {
        messages,
        stream,
        resume,
        latestRun: vi
          .fn()
          .mockResolvedValueOnce(undefined)
          .mockResolvedValue({ ...run, [field]: "other" }),
      },
      "s",
    );
    await session.load();
    await session.regenerate("q", "api");
    expect(messages).toHaveBeenCalledTimes(3);
    expect(stream).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
    expect(session.getSnapshot().busy).toBe(false);
  },
);
it.each(["cancel", "disconnect", "eof", "error"])(
  "clears live progress, tools and sources on %s",
  async (mode) => {
    const h = setup();
    await h.session.load();
    const sent = h.session.send(input);
    h.emit({ event: "delta", data: { text: "partial" } });
    h.emit({
      event: "read_sources",
      data: { runId: "r", attemptId: "a", keys: ["S1"] },
    });
    h.emit({
      event: "tool",
      data: {
        id: "t",
        kind: "tool",
        tool: "read",
        title: "read",
        status: "running",
        startedAt: "now",
      },
    });
    h.emit({
      event: "activity",
      data: { phase: "reading", message: "reading" },
    });
    if (mode === "cancel") h.session.cancel();
    if (mode === "error") h.emit({ event: "error", data: { error: "failed" } });
    if (mode === "disconnect") h.wait.reject(new Error("timeout"));
    else h.wait.resolve();
    await sent;
    const { pending, busy } = h.session.getSnapshot();
    expect(busy).toBe(false);
    expect(pending?.activity).toBeUndefined();
    expect(pending?.readSources).toBeUndefined();
    expect(pending?.content).toBe("partial");
    expect(pending?.tools?.[0].status).toBe(
      mode === "cancel" ? "cancelled" : "failed",
    );
  },
);

it("pins a started run before the first status query and never subscribes to its replacement", async () => {
  let current: ChatRun | undefined;
  const resume = vi.fn();
  const session = new ChatSession(
    "doc",
    {
      messages: async () => [],
      latestRun: async () => current,
      resume,
      stream: async (_, request, _signal, _emit, onStarted) => {
        const run: ChatRun = {
          id: "started",
          sessionId: "s",
          documentId: "doc",
          userMessageId: request.userMessageId,
          provider: "api",
          status: "running",
          startedAt: "now",
        };
        onStarted(run);
        current = { ...run, id: "replacement" };
      },
    },
    "s",
  );
  await session.load();
  await session.send(input);
  const pending = session.getSnapshot().pending!;
  expect(pending.run?.id).toBe("started");
  expect(pending.reconnectable).toBe(false);
  await session.regenerate(pending.input.userMessageId, "api");
  expect(resume).not.toHaveBeenCalled();
});
it("never appends fallback deltas after visible output", async () => {
  const h = setup();
  await h.session.load();
  const sent = h.session.send(input);
  h.emit({ event: "delta", data: { text: "original" } });
  h.emit({ event: "fallback", data: { message: "fallback" } });
  h.emit({ event: "delta", data: { text: "different answer" } });
  h.wait.resolve();
  await sent;
  expect(h.session.getSnapshot().pending).toMatchObject({
    phase: "incomplete",
    content: "original",
  });
});
