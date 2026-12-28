import { afterEach, expect, it, vi } from "vitest";
import { api, chat } from "@neoread/api";
import type { AIConfig } from "@neoread/core";
import { useReaderStore, refreshAIConfig } from "../store";
import { ChatSession } from "./chat-session";

vi.mock("@neoread/api", () => ({
  api: { messages: vi.fn().mockResolvedValue([]), providerSnapshot: vi.fn() },
  chat: vi.fn(),
}));
const config: AIConfig = {
  primary: "codex",
  models: {},
};
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
it.each([false, true])(
  "refreshes persisted configuration after chat, including thrown failures: %s",
  async (fails) => {
    vi.stubGlobal("requestAnimationFrame", (callback: () => void) =>
      setTimeout(callback, 0),
    );
    vi.stubGlobal("cancelAnimationFrame", clearTimeout);
    useReaderStore.setState({ aiConfig: config });
    const failed = { ...config, primary: "other" };
    vi.mocked(api.providerSnapshot).mockResolvedValue({
      config: failed,
      revision: 1,
      providers: [],
    });
    if (fails) vi.mocked(chat).mockRejectedValueOnce(new Error("failed"));
    else vi.mocked(chat).mockResolvedValueOnce(undefined);
    const session = new ChatSession("doc");
    await session.load();
    await session.send({
      provider: "codex",
      prompt: "test",
      context: "",
      references: [],
      attachments: [],
    });
    expect(useReaderStore.getState().aiConfig).toEqual(failed);
    session.dispose();
  },
);
it("does not overwrite a concurrent settings change with an older refresh", async () => {
  useReaderStore.setState({ aiConfig: config });
  let finish!: (value: AIConfig) => void;
  vi.mocked(api.providerSnapshot).mockReturnValue(
    new Promise((resolve) => {
      finish = (config) => resolve({ config, revision: 1, providers: [] });
    }),
  );
  const request = refreshAIConfig();
  const newer = { ...config, primary: "claude" };
  useReaderStore.setState({ aiConfig: newer, catalogRevision: 2 });
  finish(config);
  await request;
  expect(useReaderStore.getState().aiConfig).toBe(newer);
});
