// @vitest-environment jsdom
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { useReaderStore } from "./store";
import type { AIConfig, Provider, HarnessKind } from "@neoread/core";
import { api } from "@neoread/api";
import { Settings } from "./Settings";
vi.mock("./LocalModelSettings", () => ({ LocalModelSettings: () => null }));

vi.mock("@neoread/api", () => ({
  api: {
    journalRankConfig: vi.fn(async () => ({
      enabled: true,
      hasKey: false,
      selected: [],
      available: [],
    })),
    providerSnapshot: vi.fn(),
    scanProviders: vi.fn(),
    deleteProvider: vi.fn(),
    editProvider: vi.fn(),
    addProvider: vi.fn(),
    providerCandidates: vi.fn(),
    testAI: vi.fn(),
    saveAIConfig: vi.fn(async (c) => c),
    agentModels: vi.fn(async () => []),
    saveLibraryPreferences: vi.fn(async (value) => value),
  },
}));
vi.mock("@neoread/ui/components/dialog", () => {
  const Content = ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  );
  return {
    Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
      open ? <div>{children}</div> : null,
    DialogContent: Content,
    DialogFooter: Content,
    DialogHeader: Content,
    DialogTitle: Content,
    DialogDescription: Content,
  };
});
// These tests cover Agent requests and configuration, not hidden appearance or
// paper-library panels. Keep the real tabs and the controls exercised below.
vi.mock("@neoread/ui/components/tabs", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@neoread/ui/components/tabs")>();
  return {
    ...actual,
    TabsContent: (props: ComponentProps<typeof actual.TabsContent>) =>
      props.value === "display" || props.value === "papers" ? null : (
        <actual.TabsContent {...props} />
      ),
  };
});

let root: Root;
let host: HTMLDivElement;
let config: AIConfig;
let providers: Provider[];
const render = async (open = true) => {
  await act(async () =>
    root.render(<Settings open={open} onOpenChange={() => {}} />),
  );
};
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();

  config = {
    primary: "another-cli",
    models: {},
    translationProvider: "translate-cli",
  };
  useReaderStore.setState({
    catalogRevision: 0,
    providers: [],
    aiConfig: undefined,
  });
  providers = [
    {
      id: "another-cli",
      name: "Example",
      available: true,
      binary: "/opt/bin/example",
      detail: "",
    },
    {
      id: "translate-cli",
      name: "Translator",
      available: true,
      binary: "/opt/bin/translate",
      detail: "",
    },
    {
      id: "missing-cli",
      name: "Missing",
      available: false,
      binary: "",
      detail: "not found",
    },
  ].map((p) => ({
    ...p,
    kind: "unknown" as HarnessKind,
    bindingVersion: p.id,
    source: "manual" as const,
    statusCode: p.available ? ("available" as const) : ("invalid" as const),
  }));
  vi.mocked(api.providerSnapshot).mockImplementation(async () => ({
    revision: 1,
    config,
    providers,
  }));
  vi.mocked(api.scanProviders).mockImplementation(async (revision) => ({
    revision,
    config,
    providers,
  }));
  vi.mocked(api.providerCandidates).mockResolvedValue([]);
  vi.mocked(api.agentModels).mockImplementation(async (provider) => [
    {
      provider,
      id: "",
      name: provider + " default",
      supportedEfforts: ["unusual"],
    },
  ]);
  vi.mocked(api.testAI).mockResolvedValue({ text: "OK" });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("shows each built-in harness icon in local assistant settings", async () => {
  const ids: HarnessKind[] = ["agy", "dsh", "codex", "claude"];
  providers = ids.map((id) => ({
    id: "entry-" + id,
    kind: id,
    source: "scan",
    bindingVersion: id,
    statusCode: "available",
    name: id,
    available: true,
    binary: id,
    detail: "",
  }));
  await render();
  expect(host.querySelector("#settings-agent-connection h3")?.textContent).toBe(
    "本机助手",
  );
  for (const id of ids) {
    const icon = host.querySelector('[data-agent="entry-' + id + '"] .size-5');
    if (id === "codex") {
      expect((icon as HTMLElement).style.mask).toContain("url(");
      expect(icon?.parentElement?.dataset.tone).toBe("library");
    } else
      expect(icon?.getAttribute("src")).toMatch(
        /^(data:image\/svg\+xml,|.+\.svg)/,
      );
  }
});

it("renders arbitrary registered harnesses and probes only the requested binary", async () => {
  await render();
  expect(host.textContent).toContain("/opt/bin/example");
  expect(
    host.querySelector('[data-agent="another-cli"] .lucide-terminal'),
  ).toBeTruthy();
  expect(
    host.querySelector('[aria-label="问答助手"] .lucide-terminal'),
  ).toBeTruthy();
  expect(host.textContent).not.toContain("允许助手联网搜索");
  expect(
    host.querySelector<HTMLButtonElement>('[aria-label="测试 Missing"]')
      ?.disabled,
  ).toBe(true);
  expect(
    host.querySelector(
      '[data-agent="another-cli"] .tone-soft[data-tone="positive"]',
    )?.textContent,
  ).toBe("已安装");
  expect(
    host.querySelector(
      '[data-agent="missing-cli"] .tone-soft[data-tone="attention"]',
    )?.textContent,
  ).toBe("路径无效");
  expect(api.testAI).not.toHaveBeenCalled();
  await act(async () =>
    host
      .querySelector<HTMLButtonElement>('[aria-label="测试 Example"]')!
      .click(),
  );
  expect(api.testAI).toHaveBeenCalledExactlyOnceWith(
    "another-cli",
    "another-cli",
  );
  expect(
    host.querySelector('[role="status"][data-tone="positive"]')?.textContent,
  ).toBe("测试通过");
  vi.mocked(api.testAI).mockRejectedValueOnce(new Error("offline"));
  await act(async () =>
    host
      .querySelector<HTMLButtonElement>('[aria-label="测试 Example"]')!
      .click(),
  );
  expect(
    host.querySelector('[role="status"][data-tone="critical"]')?.textContent,
  ).toBe("offline");
});
it("loads each task's model and effort from its own harness", async () => {
  await render();
  for (const label of ["问答", "翻译"]) {
    expect(
      host.querySelector('[aria-label="' + label + '思考强度"]'),
    ).toBeTruthy();
  }
  expect(host.textContent).toContain("another-cli default");
  expect(host.textContent).toContain("translate-cli default");
});

it("only rescans on open or explicit refresh and applies removal atomically", async () => {
  config.translationProvider = "";
  await render();
  expect(api.scanProviders).toHaveBeenCalledExactlyOnceWith(1);
  expect(api.agentModels).toHaveBeenCalledTimes(1);
  await act(async () =>
    host
      .querySelector<HTMLButtonElement>('[aria-label="删除 Example"]')!
      .click(),
  );
  expect(host.textContent).toContain("问答、翻译跟随问答");
  expect(host.textContent).toContain("不会卸载本机程序或删除聊天记录");
  vi.mocked(api.deleteProvider).mockResolvedValue({
    revision: 2,
    providers: providers.slice(1),
    config: { primary: "", models: {} },
  });
  await act(async () =>
    host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(),
  );
  expect(api.deleteProvider).toHaveBeenCalledWith(1, "another-cli", {
    replaceChat: "",
    replaceTranslation: "",
  });
  expect(host.querySelector('[data-agent="another-cli"]')).toBeNull();
  expect(useReaderStore.getState().aiConfig?.primary).toBe("");
  expect(api.scanProviders).toHaveBeenCalledTimes(1);
  await render(false);
  vi.mocked(api.providerSnapshot).mockResolvedValue({
    revision: 2,
    config: { primary: "", models: {} },
    providers: providers.slice(1),
  });
  await render();
  expect(api.scanProviders).toHaveBeenCalledTimes(2);
  await act(async () =>
    [...host.querySelectorAll("button")]
      .find((b) => b.textContent === "扫描本机")!
      .click(),
  );
  expect(api.scanProviders).toHaveBeenCalledTimes(3);
});
it("keeps a typed path after cancelling the native chooser and submits it once", async () => {
  const chooseHarnessFile = vi.fn(async () => null);
  vi.stubGlobal("neoreadDesktop", { chooseHarnessFile });
  await render();
  const click = async (text: string) =>
    act(async () =>
      [...host.querySelectorAll("button")]
        .find((b) => b.textContent === text)!
        .click(),
    );
  await click("添加助手");
  const input = host.querySelector<HTMLInputElement>("#harness-file")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(input, "/my tools/claude");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("浏览…");
  expect(input.value).toBe("/my tools/claude");
  vi.mocked(api.addProvider).mockResolvedValue({
    config,
    revision: 2,
    providers,
  });
  await act(async () =>
    host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(),
  );
  expect(api.addProvider).toHaveBeenCalledWith(1, {
    kind: "claude",
    path: "/my tools/claude",
    name: "",
  });
  expect(api.scanProviders).toHaveBeenCalledTimes(1);
});

it("does not authorize a changed program on rename or replay a stale draft", async () => {
  providers[0] = {
    ...providers[0],
    kind: "claude",
    available: false,
    statusCode: "invalid",
  };
  await render();
  await act(async () =>
    host
      .querySelector<HTMLButtonElement>('[aria-label="编辑 Example"]')!
      .click(),
  );
  const name = host.querySelector<HTMLInputElement>(
    'input[placeholder="Claude Code"]',
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(name, "My Claude");
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  vi.mocked(api.editProvider).mockRejectedValueOnce(
    Object.assign(new Error("conflict"), { status: 412 }),
  );
  vi.mocked(api.providerSnapshot).mockResolvedValueOnce({
    revision: 2,
    providers,
    config,
  });
  const submit = host.querySelector<HTMLButtonElement>(
    'button[type="submit"]',
  )!;
  await act(async () => submit.click());
  expect(api.editProvider).toHaveBeenCalledExactlyOnceWith(1, "another-cli", {
    name: "My Claude",
  });
  expect(name.value).toBe("My Claude");
  expect(submit.disabled).toBe(true);
  expect(host.textContent).toContain("清单已更新");
  expect(api.scanProviders).toHaveBeenCalledTimes(1);
});
