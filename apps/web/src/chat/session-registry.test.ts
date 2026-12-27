import { afterEach, expect, it, vi } from "vitest";
import type { ChatRun, Message } from "@neoread/core";
import { api, watchChatRun } from "@neoread/api";
import { getChatSession } from "./session-registry";
vi.mock("../store", () => ({
  refreshAIConfig: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@neoread/api", async (importOriginal) => {
  const original = await importOriginal<typeof import("@neoread/api")>();
  return {
    ...original,
    api: {
      ...original.api,
      startChatRun: vi.fn(),
      chatSessions: vi.fn(),
      sessionMessages: vi.fn(),
      cancelChatRun: vi.fn(),
    },
    watchChatRun: vi.fn(),
  };
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
it("reconnects one run automatically without a duplicate POST", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) =>
    setTimeout(callback, 0),
  );
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  let run: ChatRun | undefined;
  let history: Message[] = [];
  vi.mocked(api.sessionMessages).mockImplementation(async () => history);
  vi.mocked(api.chatSessions).mockImplementation(async () =>
    run
      ? [
          {
            id: "session",
            documentId: "registry-doc",
            title: "",
            provider: "api",
            createdAt: "",
            updatedAt: "",
            latestRun: run,
          },
        ]
      : [],
  );
  vi.mocked(api.startChatRun).mockImplementation(
    async (_doc, _session, input) => {
      run = {
        id: "run",
        documentId: "registry-doc",
        sessionId: "session",
        userMessageId: input.userMessageId!,
        provider: "api",
        status: "running",
        startedAt: "now",
      };
      history = [
        {
          id: run.userMessageId,
          documentId: "registry-doc",
          sessionId: "session",
          role: "user",
          content: input.prompt,
          skill: input.skill,
          createdAt: "",
        },
      ];
      return run;
    },
  );
  vi.mocked(watchChatRun)
    .mockImplementationOnce(async (_doc, _session, _run, _signal, emit) => {
      emit({ event: "delta", data: { text: "partial" } });
      throw new Error("disconnected");
    })
    .mockImplementationOnce(async (_doc, _session, _run, _signal, emit) => {
      emit({ event: "delta", data: { text: "partial" } });
      run = { ...run!, status: "failed" };
      emit({ event: "error", data: { error: "502" } });
      throw new Error("502");
    })
    .mockImplementationOnce(async (_doc, _session, _run, _signal, emit) => {
      emit({ event: "delta", data: { text: "continued" } });
      history.push({
        id: "answer",
        documentId: "registry-doc",
        sessionId: "session",
        role: "assistant",
        content: "continued",
        createdAt: "",
      });
      run = { ...run!, status: "completed" };
      emit({ event: "done", data: { ok: true } });
    });
  const session = getChatSession("registry-doc", "session");
  await session.load();
  const sending = session.send({
    provider: "api",
    prompt: "question",
    skill: "review",
    context: "",
    references: [],
    attachments: [],
  });
  await vi.advanceTimersByTimeAsync(1000);
  await sending;
  expect(api.startChatRun).toHaveBeenCalledOnce();
  expect(api.startChatRun).toHaveBeenCalledWith(
    "registry-doc",
    "session",
    expect.objectContaining({ prompt: "question", skill: "review" }),
  );
  expect(watchChatRun).toHaveBeenCalledTimes(2);
  expect(session.getSnapshot().pending?.content).toBe("partial");
  vi.useRealTimers();
});
