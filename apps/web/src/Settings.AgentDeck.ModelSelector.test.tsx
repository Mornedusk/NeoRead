// @vitest-environment jsdom
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import type { AIConfig } from "@neoread/core";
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
    providers: vi.fn(),
    aiConfig: vi.fn(),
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
  vi.mocked(api.providers).mockResolvedValue([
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
  ]);
  vi.mocked(api.aiConfig).mockResolvedValue(config);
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
  const ids = ["agy", "dsh", "codex", "claude"];
  vi.mocked(api.providers).mockResolvedValue(
    ids.map((id) => ({
      id,
      name: id,
      available: true,
      binary: id,
      detail: "",
    })),
  );
  await render();
  expect(host.querySelector("#settings-agent-connection h3")?.textContent).toBe(
    "本机助手",
  );
  for (const id of ids) {
    const icon = host.querySelector('[data-agent="' + id + '"] .size-5');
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
  ).toBe("未安装");
  expect(api.testAI).not.toHaveBeenCalled();
  await act(async () =>
    host
      .querySelector<HTMLButtonElement>('[aria-label="测试 Example"]')!
      .click(),
  );
  expect(api.testAI).toHaveBeenCalledExactlyOnceWith("another-cli");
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
