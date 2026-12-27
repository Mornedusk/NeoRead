// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DocumentChatSession } from "@neoread/core";
import { SessionPicker } from "./SessionPicker";

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  workspaces: vi.fn(),
  chooseDirectory: vi.fn(),
}));
vi.mock("@neoread/api", () => ({
  api: {
    createChatSession: mocks.create,
    updateChatSession: mocks.update,
    deleteChatSession: mocks.remove,
    chatWorkspaces: mocks.workspaces,
    chooseChatWorkDirectory: mocks.chooseDirectory,
  },
}));
let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
it("creates using the updated settings choice rather than the current session's previous backend", async () => {
  const current: DocumentChatSession = {
    id: "old-session",
    documentId: "doc",
    title: "方法问题",
    provider: "api",
    createdAt: "now",
    updatedAt: "now",
  };
  const onChange = vi.fn(),
    onRefresh = vi.fn().mockResolvedValue(undefined);
  const render = async (provider: string) => {
    await act(async () =>
      root.render(
        <SessionPicker
          documentId="doc"
          sessions={[current]}
          current={current}
          provider={provider}
          onChange={onChange}
          onRefresh={onRefresh}
        />,
      ),
    );
  };
  await render("api");
  await render("codex");
  mocks.create.mockResolvedValue({
    ...current,
    id: "new-session",
    provider: "codex",
  });
  await act(async () =>
    (
      host.querySelector('[aria-label="新建会话"]') as HTMLButtonElement
    ).click(),
  );
  expect(mocks.create).toHaveBeenCalledExactlyOnceWith("doc", "codex");
  expect(onChange).toHaveBeenCalledExactlyOnceWith("new-session");
  expect(mocks.update).not.toHaveBeenCalled();
  expect(host.querySelector('[aria-label="会话后端"]')).toBeNull();
  expect(host.querySelector('[aria-label="选择会话"]')).not.toBeNull();
});

it.each([
  "running",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
] as const)(
  "does not show a separate status row for %s sessions",
  async (status) => {
    const current: DocumentChatSession = {
      id: "session",
      documentId: "doc",
      title: "方法问题",
      provider: "api",
      createdAt: "now",
      updatedAt: "now",
      latestRun: {
        id: "old-run",
        sessionId: "session",
        documentId: "doc",
        userMessageId: "question",
        provider: "api",
        status,
        startedAt: "now",
      },
    };
    await act(async () =>
      root.render(
        <SessionPicker
          documentId="doc"
          sessions={[current]}
          current={current}
          provider="api"
          onChange={() => {}}
          onRefresh={async () => {}}
        />,
      ),
    );
    expect(host.querySelector('[role="status"]')).toBeNull();
    expect(host.querySelector('[aria-label="选择会话"]')).not.toBeNull();
  },
);

const session = (id: string, title: string): DocumentChatSession => ({
  id,
  documentId: "doc",
  title,
  provider: "api",
  createdAt: "now",
  updatedAt: "now",
});
const button = (label: string) =>
  document.body.querySelector(`[aria-label="${label}"]`) as HTMLButtonElement;
const buttonWithText = (text: string) =>
  [...document.body.querySelectorAll("button")].find(
    (b) => b.textContent === text,
  ) as HTMLButtonElement;

async function renderWorkspaceSession(current: DocumentChatSession) {
  await act(async () =>
    root.render(
      <SessionPicker
        documentId="doc"
        sessions={[current, session("other", "结论问题")]}
        current={current}
        provider="api"
        onChange={() => {}}
        onRefresh={async () => {}}
      />,
    ),
  );
}

it("clears a bound folder without changing the session", async () => {
  mocks.workspaces.mockResolvedValue([]);
  await renderWorkspaceSession({
    ...session("current", "方法问题"),
    workDirectory: "/tmp/Project",
  });
  await act(async () => buttonWithText("Project").click());
  await act(async () => buttonWithText("解除绑定").click());
  expect(mocks.update).toHaveBeenCalledExactlyOnceWith("doc", "current", {
    workDirectory: "",
  });
});

it("reuses registered folders and only saves a native pick when confirmed", async () => {
  const current = session("current", "方法问题");
  const workDirectory = "/tmp/NeoRead 工作区";
  const chooseChatWorkDirectory = vi
    .fn()
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(workDirectory);
  vi.stubGlobal("neoreadDesktop", { chooseChatWorkDirectory });
  mocks.workspaces.mockResolvedValue([
    {
      id: "project",
      directory: "/tmp/Project",
      name: "Project",
    },
  ]);
  await renderWorkspaceSession(current);
  await act(async () => button("选择工作目录").click());
  expect(document.querySelector('[role="dialog"] input')).toBeNull();
  await act(async () => buttonWithText("选择其他文件夹").click());
  expect(mocks.update).not.toHaveBeenCalled();
  await act(async () => buttonWithText("Project").click());
  expect(mocks.update).toHaveBeenNthCalledWith(1, "doc", "current", {
    workspaceId: "project",
  });
  await act(async () => button("选择工作目录").click());
  await act(async () => buttonWithText("选择其他文件夹").click());
  expect(mocks.update).toHaveBeenNthCalledWith(2, "doc", "current", {
    workDirectory,
  });
});

it("searches previously bound directories", async () => {
  const current: DocumentChatSession = {
    ...session("workspace-search", "方法问题"),
    workDirectory: "/tmp/Alpha",
  };
  mocks.workspaces.mockResolvedValue([
    { id: "alpha", directory: "/tmp/Alpha", name: "Alpha" },
    { id: "beta", directory: "/tmp/Beta", name: "Beta" },
  ]);
  await renderWorkspaceSession(current);
  const trigger = host.querySelector<HTMLButtonElement>(
    '[aria-label="切换工作目录，当前为Alpha"]',
  )!;
  expect(trigger.textContent).toContain("Alpha");
  await act(async () => trigger.click());
  const query = document.querySelector<HTMLInputElement>(
    '[aria-label="搜索工作目录"]',
  )!;
  const setValue = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!.set!;
  await act(async () => {
    setValue.call(query, "beta");
    query.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(buttonWithText("Alpha")).toBe(trigger);
  expect(buttonWithText("Beta")).toBeDefined();
  await act(async () => {
    query.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
  });
  expect(mocks.update).toHaveBeenCalledExactlyOnceWith(
    "doc",
    "workspace-search",
    { workspaceId: "beta" },
  );
});

it("uses the local host folder chooser in the browser", async () => {
  const current = session("browser", "读取论文");
  const directory = "/tmp/Browser Project";
  mocks.workspaces.mockResolvedValue([]);
  mocks.chooseDirectory.mockResolvedValue({ directory });
  await renderWorkspaceSession(current);
  await act(async () => button("选择工作目录").click());
  expect(mocks.chooseDirectory).toHaveBeenCalledOnce();
  expect(mocks.update).toHaveBeenCalledExactlyOnceWith("doc", "browser", {
    workDirectory: directory,
  });
});

it("deletes the current session after confirmation and switches to another one", async () => {
  const first = session("first", "方法问题"),
    second = session("second", "结论问题");
  const onChange = vi.fn(),
    onRefresh = vi.fn().mockResolvedValue(undefined);
  mocks.remove.mockResolvedValue({ ok: true });
  await act(async () =>
    root.render(
      <SessionPicker
        documentId="doc"
        sessions={[first, second]}
        current={first}
        provider="api"
        onChange={onChange}
        onRefresh={onRefresh}
      />,
    ),
  );
  await act(async () => button("选择会话").click());
  const deletes = document.body.querySelectorAll('[aria-label="删除会话"]');
  expect(deletes).toHaveLength(2);
  await act(async () => (deletes[0] as HTMLButtonElement).click());
  expect(onChange).not.toHaveBeenCalled();
  expect(mocks.remove).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("“方法问题”中的所有对话将被删除");
  await act(async () => buttonWithText("删除").click());
  expect(mocks.remove).toHaveBeenCalledExactlyOnceWith("doc", "first");
  expect(onRefresh).toHaveBeenCalledOnce();
  expect(onChange).toHaveBeenCalledExactlyOnceWith("second");
});

it("does not delete a running session", async () => {
  const running: DocumentChatSession = {
    ...session("running", "进行中"),
    latestRun: {
      id: "run",
      sessionId: "running",
      documentId: "doc",
      userMessageId: "question",
      provider: "api",
      status: "running",
      startedAt: "now",
    },
  };
  await act(async () =>
    root.render(
      <SessionPicker
        documentId="doc"
        sessions={[running]}
        current={running}
        provider="api"
        onChange={() => {}}
        onRefresh={async () => {}}
      />,
    ),
  );
  await act(async () => button("选择会话").click());
  expect(button("删除会话").disabled).toBe(true);
});
