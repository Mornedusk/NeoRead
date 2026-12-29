// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "@neoread/api";
import { defaultTheme } from "@neoread/core";
import { useTaskCenter } from "./processing-center";
import { TaskSlot } from "./TaskSlot";
import { App } from "./App";
import { useReaderStore } from "./store";
vi.mock("./LocalModelSettings", () => ({ LocalModelSettings: () => null }));

vi.mock("@neoread/api", () => ({
  RequestError: class extends Error {},
  api: {
    documents: vi.fn().mockRejectedValue(new Error("library unavailable")),
    libraryPreferences: vi.fn().mockResolvedValue({}),
    trash: vi.fn().mockResolvedValue([]),
    settings: vi.fn(),
    saveSettings: vi.fn().mockResolvedValue(undefined),
  },
}));
vi.mock("./shortcuts/shortcuts", () => ({
  isMac: () => false,
  useShortcut: vi.fn(),
  loadBindings: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("./processing-center", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./processing-center")>()),
  useProcessing: () => ({ jobs: [] }),
}));
vi.mock("./appearance", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./appearance")>()),
  useResolvedTheme: () => defaultTheme,
}));
vi.mock("./Settings", () => ({ Settings: () => null }));
vi.mock("./Workspace", () => ({ Workspace: () => null }));
vi.mock("./papers/PaperLibrary", () => ({ PaperLibrary: () => null }));
vi.mock("./LibrarySidebar", () => ({ LibrarySidebar: () => null }));
vi.mock("./papers/ImportPaperDialog", () => ({
  ImportPaperDialog: () => null,
}));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
it.each([true, false])(
  "only saves successfully hydrated settings after library startup fails (%s)",
  async (success) => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    useReaderStore.setState({
      theme: defaultTheme,
      active: null,
      documents: [],
      trash: [],
      libraryPreferences: {},
    });
    let resolve!: (value: typeof defaultTheme) => void;
    let reject!: (error: Error) => void;
    vi.mocked(api.settings).mockReturnValue(
      new Promise((yes, no) => {
        resolve = yes;
        reject = no;
      }),
    );
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(<App />));
      await act(async () => vi.advanceTimersByTimeAsync(500));
      expect(api.saveSettings).not.toHaveBeenCalled();
      await act(async () => {
        if (success) resolve({ ...defaultTheme, zoom: 1.5 });
        else reject(new Error("settings unavailable"));
      });
      await act(async () =>
        useReaderStore
          .getState()
          .setTheme({ ...useReaderStore.getState().theme, zoom: 2 }),
      );
      await act(async () => vi.advanceTimersByTimeAsync(500));
      if (success)
        expect(api.saveSettings).toHaveBeenLastCalledWith(
          expect.objectContaining({ zoom: 2 }),
        );
      else expect(api.saveSettings).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
    }
  },
);

it.each(["ctrlKey", "metaKey"])(
  "opens processing through %s + K quick search and restores focus on Escape",
  async (modifier) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.mocked(api.settings).mockResolvedValue({
      ...defaultTheme,
      primaryLanguage: "zh",
    });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <>
            <TaskSlot placement="library" />
            <App />
          </>,
        ),
      );
      await act(async () => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "k",
            [modifier]: true,
            bubbles: true,
          }),
        );
      });
      const dialog = document.querySelector('[role="dialog"]')!;
      const input = dialog.querySelector("input")!;
      for (const keyword of [
        "任务",
        "进度",
        "解析",
        "识别",
        "翻译",
        "队列",
        "监视",
      ]) {
        await act(async () => {
          Object.getOwnPropertyDescriptor(
            HTMLInputElement.prototype,
            "value",
          )!.set!.call(input, keyword);
          input.dispatchEvent(new Event("input", { bubbles: true }));
        });
        expect(dialog.querySelector(".overflow-auto button")?.textContent).toBe(
          "处理任务",
        );
      }
      await act(async () =>
        dialog
          .querySelector<HTMLButtonElement>(".overflow-auto button")!
          .click(),
      );
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(
        document.getElementById("task-heading"),
      );
      expect(
        document.getElementById("processing-center")?.getAttribute("role"),
      ).toBe("region");
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      });
      expect(document.getElementById("processing-center")).toBeNull();
      expect(document.activeElement).toBe(host.querySelector(".task-toggle"));
    } finally {
      await act(async () => root.unmount());
      useTaskCenter.setState(useTaskCenter.getInitialState(), true);
      host.remove();
    }
  },
);
