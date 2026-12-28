// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Processing } from "@neoread/core";
import { api } from "@neoread/api";
import { ProcessingMonitor, useProcessing } from "./ProcessingStatus";
import { useReaderStore } from "./store";
import { installMotionPreference } from "./motion";
import { readFileSync } from "node:fs";
const css = readFileSync("apps/web/src/styles/processing.css", "utf8");

vi.mock("@neoread/api", () => ({
  api: { processing: vi.fn(), process: vi.fn(), setAssistance: vi.fn() },
}));
const initial: Processing = {
  documentId: "doc",
  phase: "learning",
  status: "running",
  pagesDone: 2,
  pagesTotal: 20,
  translationsDone: 0,
  translationsTotal: 0,
  updatedAt: "",
  detail: "",
};
const openDocument = vi.fn(),
  settings = vi.fn();
let root: Root, host: HTMLDivElement;
let job: Processing;
let uninstall: () => void;
function Probe() {
  const { jobs } = useProcessing();
  return (
    <div onClick={openDocument} onDoubleClick={openDocument}>
      <ProcessingMonitor
        placement="row"
        job={jobs[0]}
        title="文献标题"
        onSettings={settings}
      />
    </div>
  );
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  job = { ...initial };
  vi.mocked(api.processing).mockImplementation(async () => [job]);
  openDocument.mockClear();
  settings.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  uninstall = installMotionPreference(document);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  uninstall();
  useReaderStore.getState().setTheme({ reducedMotion: false });
  delete document.documentElement.dataset.reducedMotion;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const tick = () => act(async () => vi.advanceTimersByTimeAsync(1200));
const panel = () => document.querySelector<HTMLElement>(".processing-monitor")!;
async function expand() {
  const button = host.querySelector<HTMLButtonElement>(
    "[data-slot=popover-trigger]",
  )!;
  expect(button.getAttribute("aria-label")).toContain("实时处理监视器");
  await act(async () => button.click());
  expect(panel()).toBeTruthy();
}
it("shares measurements across the inline trigger and live portal without opening the paper", async () => {
  await act(async () => root.render(<Probe />));
  expect(host.textContent).not.toContain("页/秒");
  expect(host.querySelector(".monitor-chart")).toBeNull();
  await expand();
  expect(panel().textContent).toContain("计算中…");
  const line = () =>
    panel().querySelector("svg polyline")?.getAttribute("points");
  expect(line()).toBeUndefined();
  expect(panel().querySelector(".monitor-axis")).toBeTruthy();
  expect(
    panel().querySelector("svg")?.getAttribute("preserveAspectRatio"),
  ).not.toBe("none");
  job = { ...job, pagesDone: 8 };
  await tick();
  expect(host.textContent).toContain("5.0 页/秒");
  expect(host.textContent).toContain("40%");
  expect(panel().textContent).toContain("文献标题");
  expect(panel().textContent).toContain("峰值 5.0 页/秒");
  expect(panel().textContent).toContain("PP-DocLayoutV4");
  expect(panel().textContent).toContain("约 3 秒");
  expect(panel().querySelectorAll("ol li")).toHaveLength(3);
  expect(panel().querySelectorAll("dl dt")).toHaveLength(3);
  const points = () =>
    line()!
      .split(" ")
      .map((p) => p.split(",").map(Number));
  // We joined at 10%, so the first 35 units have progress but no invented throughput.
  expect(points().map((p) => p[0])).toEqual([35, 140]);
  expect(panel().querySelector<HTMLElement>(".monitor-fill")?.style.width).toBe(
    "40%",
  );
  expect(
    panel().querySelector<HTMLDivElement>(".monitor-guide i")?.style.left,
  ).toBe("40%");
  const guide = () =>
    parseFloat(
      panel().querySelector<HTMLDivElement>(".monitor-guide")!.style.top,
    );
  const y = guide();
  expect(y).toBeCloseTo(points().at(-1)![1]);
  job = { ...job, pagesDone: 10 };
  await tick();
  expect(guide()).toBeGreaterThan(y);
  expect(guide()).toBeCloseTo(points().at(-1)![1]);
  expect(points().at(-1)![0]).toBe(175);
  expect(panel().querySelector(".monitor-speed")?.textContent).toBe(
    "3.3 页/秒",
  );
  expect(panel().querySelector("[role=progressbar]")).toBeNull();
  expect(panel().textContent).toContain("已用 00:02");
  expect(panel().querySelector("linearGradient")).toBeTruthy();
  expect(panel().querySelector(".monitor-chart i")).toBeTruthy();
  await act(async () => panel().click());
  expect(openDocument).not.toHaveBeenCalled();
  job = {
    ...job,
    phase: "translating",
    status: "running",
    translationsTotal: 40,
    translationsDone: 2,
  };
  await tick();
  expect(panel().dataset.tone).toBe("attention");
  expect(panel().textContent).not.toContain("页/秒");
  expect(line()).toBeUndefined();
  await act(async () =>
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    ),
  );
  expect(host.querySelector("button")?.getAttribute("aria-expanded")).toBe(
    "false",
  );
});
it("shares engine startup wording and keeps the final measured chart in the open monitor", async () => {
  job = {
    ...initial,
    phase: "translating",
    status: "paused",
    enabled: false,
    conversionsDone: 0,
    conversionsTotal: 4,
    converting: { status: "queued", detail: "等待本地识别" },
  };
  await act(async () => root.render(<Probe />));
  await expand();
  expect(host.querySelector(".monitor-label")?.textContent).toBe("启动中");
  expect(panel().querySelector(".monitor-heading strong")?.textContent).toBe(
    "启动中",
  );
  expect(panel().querySelector("[aria-current=step]")?.textContent).toBe(
    "公式启动中",
  );
  expect(panel().textContent).toContain("本地引擎启动中…");
  expect(panel().textContent).not.toMatch(/等待本地识别|公式排队中/);
  job = { ...job, converting: { status: "running", detail: "" } };
  await tick();
  job = { ...job, conversionsDone: 3 };
  await tick();
  expect(panel().textContent).toContain("峰值 2.5 块/秒");
  job = {
    ...job,
    conversionsDone: 4,
    converting: { status: "complete", detail: "本地识别完成" },
  };
  await tick();
  expect(panel().dataset.tone).toBe("positive");
  expect(panel().querySelector(".monitor-heading strong")?.textContent).toBe(
    "100%",
  );
  expect(panel().textContent).toContain("已用 00:02");
  expect(panel().textContent).toContain("平均速度1.7 块/秒");
  expect(panel().textContent).toContain("峰值 2.5 块/秒");
  expect(host.querySelector(".monitor-ridge")).toBeTruthy();
  const line = () => panel().querySelector("polyline")?.getAttribute("points");
  const frozen = line();
  expect(frozen).toMatch(/ 350,[\d.]+$/);
  vi.mocked(api.processing).mockRejectedValueOnce(new Error("offline"));
  await act(async () => vi.advanceTimersByTimeAsync(10000));
  expect(line()).toBe(frozen);
  await act(async () => vi.advanceTimersByTimeAsync(10000));
  expect(line()).toBe(frozen);
  expect(panel().textContent).toContain("已用 00:02");
});
it("routes waiting jobs to AI settings", async () => {
  job = { ...initial, phase: "translating", status: "waiting" };
  await act(async () => root.render(<Probe />));
  await expand();
  await act(async () => panel().querySelector("button")!.click());
  expect(settings).toHaveBeenCalledOnce();
  expect(openDocument).not.toHaveBeenCalled();
});
it("uses the app motion preference and drops a completed cover immediately", async () => {
  useReaderStore.getState().setTheme({ reducedMotion: true });
  expect(document.documentElement.dataset.reducedMotion).toBe("true");
  const draw = () =>
    act(async () =>
      root.render(
        <ProcessingMonitor
          placement="cover"
          job={job}
          title="文献标题"
          onSettings={settings}
        />,
      ),
    );
  await draw();
  expect(host.querySelector(".cover-processing")).toBeTruthy();
  job = { ...job, phase: "ready", status: "complete" };
  await draw();
  expect(host.textContent).toBe("");
  const reduced = css.slice(css.indexOf(':root[data-reduced-motion="true"]'));
  expect(reduced).toContain("animation: none");
  expect(reduced).toContain(".monitor-guide");
  expect(reduced).toContain(".monitor-speed");
  expect(reduced).toContain("transition: none");
  expect(reduced).toContain("content: none");
  expect(css).not.toContain("prefers-reduced-motion");
});

it("shares the retry lock between the failed stage and its popover", async () => {
  job = { ...initial, status: "failed", detail: "解析失败" };
  await act(async () => root.render(<Probe />));
  await expand();
  expect(panel().dataset.tone).toBe("critical");
  await act(async () => panel().querySelector("button")!.click());
  expect(api.process).toHaveBeenCalledExactlyOnceWith("doc");
  expect(panel().querySelector("button")!.disabled).toBe(true);
  expect(
    host.querySelector<HTMLButtonElement>('[aria-label="重试解析"]')!.disabled,
  ).toBe(true);
  expect(openDocument).not.toHaveBeenCalled();
});
it("can start translation when it is off", async () => {
  job = {
    ...initial,
    phase: "translating",
    status: "paused",
    enabled: false,
    manualTranslation: true,
  };
  await act(async () => root.render(<Probe />));
  await act(async () => host.querySelector("button")!.click());
  expect(api.setAssistance).toHaveBeenCalledExactlyOnceWith("doc", "start");
  expect(openDocument).not.toHaveBeenCalled();
});

it("shows the configured translation instance and allows pausing only resumable translation", async () => {
  useReaderStore.setState({
    aiConfig: {
      primary: "cli-id",
      models: {},
      translationModels: { "cli-id": "local-model" },
    },
    providers: [
      {
        id: "cli-id",
        kind: "claude",
        name: "My CLI",
        source: "manual",
        binary: "/tools/claude",
        available: true,
        bindingVersion: "binding",
        detail: "",
        statusCode: "available",
      },
    ],
  });
  job = {
    ...initial,
    phase: "translating",
    status: "running",
    enabled: true,
    translationsTotal: 12,
    translationsDone: 4,
    startedAt: "2026-12-28T00:00:00Z",
  };
  await act(async () => root.render(<Probe />));
  await expand();
  expect(panel().textContent).toContain("My CLI · local-model");
  await act(async () =>
    panel()
      .querySelector<HTMLButtonElement>('[aria-label="暂停翻译"]')!
      .click(),
  );
  expect(api.setAssistance).toHaveBeenCalledWith("doc", "pause");
  job = { ...job, status: "paused", enabled: false };
  await tick();
  await act(async () =>
    panel()
      .querySelector<HTMLButtonElement>('[aria-label="继续翻译"]')!
      .click(),
  );
  expect(api.setAssistance).toHaveBeenCalledWith("doc", "resume");
  job = {
    ...job,
    status: "running",
    enabled: true,
    translationScopeKind: "chapter",
  };
  await tick();
  expect(panel().querySelector('[aria-label="暂停翻译"]')).toBeNull();
});
