// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Processing } from "@neoread/core";
import { toast } from "sonner";
import { useAgentWaitNotice } from "./agent-wait-notice";
import { useReaderStore } from "./store";

vi.mock("sonner", () => ({ toast: { warning: vi.fn(), dismiss: vi.fn() } }));

const job = (
  documentId: string,
  waiting: boolean,
  waitReason?: Processing["waitReason"],
) =>
  ({
    documentId,
    phase: "translating",
    status: waiting ? "waiting" : "queued",
    waitReason,
  }) as Processing;

type Options = {
  action: { label: string; onClick: () => void };
  onDismiss: () => void;
  description: string;
};
const lastOptions = () =>
  vi.mocked(toast.warning).mock.calls.at(-1)![1] as unknown as Options;
const lastTitle = () => vi.mocked(toast.warning).mock.calls.at(-1)![0];

function Probe({ jobs, open }: { jobs: Processing[]; open: () => void }) {
  useAgentWaitNotice(jobs, open);
  return null;
}

let host: HTMLDivElement;
let root: Root;
const render = (jobs: Processing[], open = vi.fn()) =>
  act(async () => root.render(<Probe jobs={jobs} open={open} />));

describe("useAgentWaitNotice", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.clearAllMocks();
    useReaderStore.setState({
      documents: [
        { id: "a", title: "Paper A" },
        { id: "b", title: "Paper B" },
      ] as never,
      aiConfig: { primary: "agy", translationProvider: "dsh", models: {} },
      providers: [{ id: "dsh", name: "DeepSeek Harness" }] as never,
    });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("directs paused translation to its own assistant settings", async () => {
    const open = vi.fn();
    await render([job("a", true)], open);
    expect(lastTitle()).toBe("翻译助手不可用");
    expect(lastOptions().description).toBe(
      "《Paper A》的翻译已暂停，请在设置中检查或切换翻译助手，恢复可用后将自动继续",
    );
    lastOptions().action.onClick();
    expect(open).toHaveBeenCalled();
  });

  it("excludes local OCR from both standalone and mixed assistant notices", async () => {
    const local = {
      ...job("a", true, "ocr"),
      translating: { status: "waiting" as const, detail: "" },
    };
    await render([local]);
    expect(toast.warning).not.toHaveBeenCalled();
    await render([local, job("b", true, "billing")]);
    expect(lastTitle()).toBe("DeepSeek Harness 额度不足");
    expect(lastOptions().description).toContain("《Paper B》");
    expect(lastOptions().description).not.toContain("Paper A");
  });

  it("names a rejected login or exhausted quota of the connected agent", async () => {
    await render([job("a", true, "authentication")]);
    expect(lastTitle()).toBe("DeepSeek Harness 登录已失效");
    lastOptions().action.onClick();
    // A new document waiting reopens the notice with its own reason.
    await render([job("b", true, "billing")]);
    expect(lastTitle()).toBe("DeepSeek Harness 额度不足");
  });

  it("identifies the effective assistant when only parallel translation waits", async () => {
    useReaderStore.setState({ aiConfig: { primary: "agy", models: {} } });
    await render([
      {
        ...job("a", false, "permission"),
        status: "running",
        translating: { status: "waiting", detail: "" },
      },
    ]);
    expect(lastTitle()).toBe("agy 无权使用当前模型");
    expect(lastOptions().description).toContain("《Paper A》的翻译已暂停");
  });

  it("stays closed after dismissal until another document waits, and closes on resume", async () => {
    vi.useFakeTimers();
    await render([job("a", true)]);
    lastOptions().onDismiss();
    await act(async () =>
      useReaderStore.setState({
        documents: [...useReaderStore.getState().documents],
      }),
    );
    await render([job("a", true)]);
    // A retry that briefly leaves waiting and is rejected again stays quiet.
    await render([job("a", false)]);
    await render([job("a", true)]);
    await act(async () => vi.advanceTimersByTime(10_000));
    expect(toast.warning).toHaveBeenCalledTimes(1);

    await render([job("a", true), job("b", true)]);
    expect(toast.warning).toHaveBeenCalledTimes(2);
    expect(lastOptions().description).toContain("等 2 份文档");

    await render([job("a", false), job("b", false)]);
    expect(toast.dismiss).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(5_000));
    expect(toast.dismiss).toHaveBeenCalledWith("agent-waiting");
  });
});
