// @vitest-environment jsdom
import { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TaskManager } from "./TaskManager";
import type { Processing, Document as Paper } from "@neoread/core";
import { api } from "@neoread/api";
import { ProcessingMonitor } from "./ProcessingStatus";
import { openTaskCenter, useProcessing } from "./processing-center";
import { useReaderStore } from "./store";
import { installMotionPreference } from "./motion";
import { readFileSync } from "node:fs";
const css = readFileSync("apps/web/src/styles/processing.css", "utf8");

vi.mock("@neoread/api", () => ({
  api: {
    localEngine: vi.fn(),
    processing: vi.fn(),
    controlProcessing: vi.fn(),
    setAssistance: vi.fn(),
  },
}));
const initial: Processing = {
  documentId: "doc",
  phase: "learning",
  status: "running",
  pagesDone: 2,
  pagesTotal: 20,
  enabled: true,
  incomplete: false,
  translationsDone: 0,
  translationsTotal: 0,
  updatedAt: "",
  detail: "",
};
function metrics(done: number, rate: number, elapsedMs: number) {
  return {
    runId: "run",
    startedAt: "2026-12-28T00:00:00Z",
    elapsedMs,
    currentRate: rate,
    averageRate: rate,
    peakRate: rate,
    totalFinalized: true,
    samples: [
      { done: 0, elapsedMs: 0, rate: 0 },
      { done, elapsedMs, rate },
    ],
  };
}
const selectDocument = vi.fn(),
  openDocument = vi.fn(),
  settings = vi.fn();
let root: Root, host: HTMLDivElement;
let job: Processing;
let uninstall: () => void;
function Manager({ jobs }: { jobs: Processing[] }) {
  return (
    <TaskManager
      tabsShown={false}
      reading={false}
      documents={[{ id: "doc", title: "文献标题" } as Paper]}
      jobsById={new Map(jobs.map((j) => [j.documentId, j]))}
      openDocument={openDocument}
      openSettings={settings}
    />
  );
}
function Probe({
  placement = "row",
}: {
  placement?: "row" | "cover" | "reader";
}) {
  const { jobs } = useProcessing();
  return (
    <>
      <div onClick={selectDocument} onDoubleClick={openDocument}>
        <ProcessingMonitor placement={placement} job={jobs[0]} />
      </div>
      <Manager jobs={jobs} />
    </>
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
  vi.clearAllMocks();
  vi.mocked(api.processing).mockImplementation(async () => [job]);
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
const panel = () => document.querySelector<HTMLElement>(".task-row")!;
async function expand() {
  await act(async () => openTaskCenter());
  await act(async () =>
    panel()
      .querySelector<HTMLButtonElement>("[aria-current=step] button")!
      .click(),
  );
}
function clickAndDoubleClick(target: HTMLElement) {
  target.click();
  target.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
}
it.each(["row", "cover", "reader"] as const)(
  "lets clicks on the %s progress reach its parent without opening the task center",
  async (placement) => {
    await act(async () => root.render(<Probe placement={placement} />));
    const progress = host.querySelector<HTMLElement>("[role=progressbar]")!;
    expect(progress.closest("[data-row-action]")).toBeNull();
    expect(
      host.querySelector(".monitor-trigger, .monitor-line > svg, button"),
    ).toBeNull();
    await act(async () => clickAndDoubleClick(progress));
    expect(selectDocument).toHaveBeenCalledOnce();
    expect(openDocument).toHaveBeenCalledOnce();
    expect(host.querySelector("#processing-center")).toBeNull();
  },
);
it.each(["row", "cover", "reader"] as const)(
  "keeps the measured %s bar read-only across translation states",
  async (placement) => {
    for (const status of ["running", "paused", "failed", "waiting"] as const) {
      job = {
        ...initial,
        phase: "translating",
        status,
        startedAt: "2026-12-28T00:00:00Z",
        translationsDone: 4,
        translationsTotal: 10,
        telemetry: { translation: metrics(4, 2, 2000) },
      };
      await act(async () =>
        root.render(<ProcessingMonitor job={job} placement={placement} />),
      );
      const bar = host.querySelector<HTMLElement>(".monitor-summary")!;
      expect(host.querySelector("button, [data-row-action]")).toBeNull();
      expect(bar.dataset.active).toBe(String(status === "running"));
      expect(bar.querySelector<HTMLElement>(".monitor-fill")!.style.width).toBe(
        "40%",
      );
      expect(
        bar.querySelector<HTMLElement>(".monitor-ridge")!.style.clipPath,
      ).toMatch(/^polygon\(0% 100%,0% 100%,40% [\d.]+%,40% 100%\)$/);
    }
  },
);
it("passes pointer events through all three progress surfaces", () => {
  expect(css).toMatch(/\.recognition-progress\s*{[^}]*pointer-events: none;/);
  expect(readFileSync("apps/web/src/styles/covers.css", "utf8")).toMatch(
    /\.cover-processing\s*{[^}]*pointer-events: none;/,
  );
  expect(readFileSync("apps/web/src/styles/papers.css", "utf8")).toMatch(
    /\.paper-title-processing\s*{[^}]*pointer-events: none;/,
  );
  expect(css).toMatch(
    /\.monitor-summary\[data-active="true"\] \.monitor-fill::after\s*{[^}]*animation: processing-light/,
  );
});
it("shares measurements across inline progress and the task center without opening the paper", async () => {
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
  const layout = metrics(8, 5, 1200);
  layout.samples[0].done = 2;
  job = { ...job, pagesDone: 8, telemetry: { layout } };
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
  job = {
    ...job,
    pagesDone: 10,
    telemetry: {
      layout: {
        ...layout,
        currentRate: 3.3,
        elapsedMs: 2400,
        samples: [...layout.samples, { done: 10, rate: 3.3, elapsedMs: 2400 }],
      },
    },
  };
  await tick();
  expect(guide()).toBeGreaterThan(y);
  expect(guide()).toBeCloseTo(points().at(-1)![1]);
  expect(points().at(-1)![0]).toBe(175);
  expect(panel().querySelector(".monitor-speed")?.textContent).toBe(
    "3.3 页/秒",
  );
  expect(panel().querySelector("[role=progressbar]")).toBeTruthy();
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
  expect(panel().dataset.tone).toBe("positive");
  await act(async () =>
    panel().querySelectorAll<HTMLButtonElement>("ol button")[2].click(),
  );
  expect(panel().dataset.tone).toBe("attention");
  expect(panel().textContent).not.toContain("页/秒");
  expect(line()).toBeUndefined();
  await act(async () =>
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    ),
  );
  expect(panel()).toBeNull();
});
it("shows the live full-book reparse instead of the previous layout", async () => {
  job = {
    ...initial,
    phase: "translating",
    retranslating: true,
    reparsing: true,
    bookLayout: { status: "complete", pagesDone: 470, pagesTotal: 470 },
    pagesTotal: 470,
    pagesDone: 87,
    telemetry: { layout: metrics(87, 3, 29000) },
  };
  await act(async () => root.render(<Probe />));
  await expand();
  expect(panel().textContent).toContain("版面解析");
  expect(panel().textContent).toContain("87 / 470 页");
  expect(panel().textContent).toContain("3.0 页/秒");
  expect(panel().querySelector("svg polyline")).toBeTruthy();
  expect(panel().textContent).toContain("公式等待版面");
  expect(panel().textContent).not.toContain("翻译处理中");
});
it("shows recognition queuing and keeps the final measured chart in the open monitor", async () => {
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
  expect(host.querySelector(".monitor-label")?.textContent).toBe("排队中");
  expect(panel().querySelector(".monitor-speed")?.textContent).toBe("排队中");
  expect(panel().querySelector("[aria-current=step]")?.textContent).toBe(
    "公式排队中",
  );
  expect(panel().textContent).toContain("等待本地识别");
  expect(panel().textContent).not.toContain("启动中");
  job = { ...job, converting: { status: "running", detail: "" } };
  await tick();
  const vision = metrics(3, 2.5, 1200);
  job = { ...job, conversionsDone: 3, telemetry: { vision } };
  await tick();
  expect(panel().textContent).toContain("峰值 2.5 块/秒");
  job = {
    ...job,
    conversionsDone: 4,
    telemetry: {
      vision: {
        ...vision,
        currentRate: 0,
        averageRate: 1.7,
        elapsedMs: 2400,
        samples: [...vision.samples, { done: 4, rate: 1.7, elapsedMs: 2400 }],
      },
    },
    converting: { status: "complete", detail: "本地识别完成" },
  };
  await tick();
  expect(panel().dataset.tone).toBe("positive");
  expect(panel().querySelector(".monitor-speed")?.textContent).toBe("已完成");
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
it("keeps local OCR waits out of AI settings even when translation is selected", async () => {
  job = {
    ...initial,
    phase: "translating",
    status: "waiting",
    waitReason: "ocr",
    translating: { status: "waiting", detail: "" },
    converting: { status: "running", detail: "" },
  };
  await act(async () => root.render(<Probe />));
  await expand();
  await act(async () =>
    panel().querySelectorAll<HTMLButtonElement>("ol button")[2].click(),
  );
  expect(panel().textContent).toContain("等待本地文字识别");
  expect(document.querySelector('[aria-label="前往 AI 设置"]')).toBeNull();
  expect(settings).not.toHaveBeenCalled();
});
it("routes assistant waits to AI settings", async () => {
  job = { ...initial, phase: "translating", status: "waiting" };
  await act(async () => root.render(<Probe />));
  await expand();
  await act(async () =>
    panel()
      .querySelector<HTMLButtonElement>('[aria-label="前往 AI 设置"]')!
      .click(),
  );
  expect(settings).toHaveBeenCalledOnce();
  expect(openDocument).not.toHaveBeenCalled();
});
it("lays out narrow cover labels, percentages, counts and rates in two columns", () => {
  const container = (width: number) =>
    css.split(`@container (width < ${width}px) {`)[1].split(/\n}/)[0];
  const narrow = container(172);
  expect(narrow).toContain("grid-template-columns: minmax(0, 1fr) auto;");
  expect(narrow).not.toContain("margin-right: auto");
  const cells = [".monitor-label", ".monitor-line strong"];
  cells.forEach((selector, index) => {
    const rule = narrow.split(selector + " {")[1].split("}")[0];
    expect(rule).toContain(`grid-column: ${index + 1};`);
    expect(rule).toContain("grid-row: 1;");
  });
  expect(narrow).toMatch(/\.monitor-label\s*{[^}]*margin-right: 0;/);
  expect(narrow).toMatch(/\.monitor-label\s*{[^}]*max-width: 100%;/);
  expect(narrow).toMatch(/\.monitor-count\s*{[^}]*grid-column: 1 \/ 2;/);
  expect(narrow).toMatch(/\.monitor-rate\s*{[^}]*grid-column: 2 \/ -1;/);
  const tiny = container(117);
  expect(tiny).toMatch(/\.monitor-count\s*{[^}]*grid-column: 1 \/ -1;/);
  expect(tiny).toMatch(/\.monitor-rate\s*{[^}]*grid-row: 3;/);
});

it("uses the app motion preference and drops a completed cover immediately", async () => {
  useReaderStore.getState().setTheme({ reducedMotion: true });
  expect(document.documentElement.dataset.reducedMotion).toBe("true");
  const draw = () =>
    act(async () =>
      root.render(<ProcessingMonitor placement="cover" job={job} />),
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
  expect(css).toContain("prefers-reduced-motion");
});

it("locks the only retry action in the task center until refresh", async () => {
  job = { ...initial, status: "failed", detail: "解析失败" };
  await act(async () => root.render(<Probe />));
  await expand();
  expect(panel().dataset.tone).toBe("critical");
  const retry = panel().querySelector<HTMLButtonElement>(
    '[aria-label="重试解析"]',
  )!;
  act(() => retry.click());
  expect(api.controlProcessing).toHaveBeenCalledExactlyOnceWith(
    "doc",
    "layout",
    "retry",
  );
  expect(host.querySelectorAll('[aria-label="重试解析"]')).toHaveLength(1);
  expect(retry.disabled).toBe(true);
  await act(async () => {});
  expect(retry.disabled).toBe(false);
  expect(openDocument).not.toHaveBeenCalled();
});
async function checkIsolatedAction(selector: string) {
  const action = host.querySelector<HTMLElement>(selector)!;
  expect(action.hasAttribute("data-row-action")).toBe(true);
  await act(async () => clickAndDoubleClick(action));
  expect(selectDocument).not.toHaveBeenCalled();
  expect(openDocument).not.toHaveBeenCalled();
  expect(host.querySelector("#processing-center")).toBeNull();
}
it.each(["row", "cover"] as const)(
  "isolates manual translation on the %s",
  async (placement) => {
    job = {
      ...initial,
      phase: "translating",
      status: "paused",
      enabled: false,
      manualTranslation: true,
    };
    await act(async () => root.render(<Probe placement={placement} />));
    await checkIsolatedAction('button[aria-label="翻译"]');
    if (placement === "cover") await checkIsolatedAction(".cover-analyze");
    expect(api.setAssistance).toHaveBeenCalledExactlyOnceWith("doc", "start");
  },
);

it("shows the configured translation instance and controls full and chapter translation", async () => {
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
      .querySelector<HTMLButtonElement>('[aria-label="暂停 AI 翻译"]')!
      .click(),
  );
  expect(api.controlProcessing).toHaveBeenCalledWith(
    "doc",
    "translation",
    "pause",
  );
  job = { ...job, status: "paused", paused: { translation: true } };
  await tick();
  job = {
    ...job,
    status: "running",
    paused: undefined,
    translationScopeKind: "chapter",
  };
  await act(async () =>
    panel()
      .querySelector<HTMLButtonElement>('[aria-label="继续 AI 翻译"]')!
      .click(),
  );
  expect(api.controlProcessing).toHaveBeenCalledWith(
    "doc",
    "translation",
    "resume",
  );
  expect(
    panel().querySelector('[aria-label="暂停 AI 翻译"]')?.textContent,
  ).toBe("暂停");
});
it.each([
  ["running", 1200],
  ["failed", 10000],
] as const)(
  "recovers the %s snapshot across a hidden window and a failed refresh",
  async (status, interval) => {
    job = { ...job, status, telemetry: { layout: metrics(2, 1, 67000) } };
    await act(async () => root.render(<Probe />));
    await expand();
    const line = () =>
      panel().querySelector("polyline")?.getAttribute("points");
    const original = line();
    expect(original).toBeTruthy();
    const visibility = vi.spyOn(document, "visibilityState", "get");
    async function change(state: DocumentVisibilityState) {
      visibility.mockReturnValue(state);
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
    }
    try {
      await change("hidden");
      await act(async () => vi.advanceTimersByTimeAsync(30000));
      expect(line()).toBe(original);
      vi.mocked(api.processing).mockRejectedValueOnce(new Error("offline"));
      await change("visible");
      expect(line()).toBe(original);
      expect(panel().textContent).toContain("已用 01:07");
      expect(api.processing).toHaveBeenCalledTimes(3);
      const layout = job.telemetry!.layout!;
      job = {
        ...job,
        status: "running",
        pagesDone: 4,
        telemetry: {
          layout: {
            ...layout,
            elapsedMs: 107000,
            samples: [
              ...layout.samples,
              { done: 4, rate: 1, elapsedMs: 107000 },
            ],
          },
        },
      };
      await act(async () => vi.advanceTimersByTimeAsync(interval - 1));
      expect(api.processing).toHaveBeenCalledTimes(3);
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(api.processing).toHaveBeenCalledTimes(4);
      expect(line()).toEqual(original + " 70," + original!.split(",").at(-1));
      expect(panel().textContent).toContain("已用 01:47");
    } finally {
      visibility.mockRestore();
    }
  },
);

it("keeps independent histories selectable while book recognition waits and resumes", async () => {
  const vision = {
    ...metrics(4, 2, 22000),
    totalFinalized: false,
    currentRate: 0,
    samples: [
      ...metrics(4, 2, 21000).samples,
      { done: 4, rate: 0, elapsedMs: 22000 },
    ],
  };
  job = {
    ...job,
    phase: "translating",
    bookLayout: { status: "running", pagesDone: 10, pagesTotal: 20 },
    converting: { status: "waiting", detail: "等待后续版面" },
    conversionsDone: 4,
    conversionsTotal: 4,
    translationsDone: 1,
    translationsTotal: 10,
    telemetry: {
      layout: metrics(10, 1, 11000),
      vision,
      translation: metrics(1, 3, 33000),
    },
  };
  await act(async () => root.render(<Probe />));
  await expand();
  const line = () => panel().querySelector("polyline")!.getAttribute("points");
  expect(panel().querySelector("[aria-current=step]")?.textContent).toBe(
    "版面50%",
  );
  const select = async (index: number) =>
    act(async () =>
      panel().querySelectorAll<HTMLButtonElement>("ol button")[index].click(),
    );
  await select(1);
  const frozen = line();
  expect(frozen).toMatch(/350,100$/);
  expect(panel().textContent).toContain("等待版面");
  expect(panel().querySelector("[aria-current=step]")?.textContent).toBe(
    "公式等待版面",
  );
  expect(panel().querySelector('[aria-label="前往 AI 设置"]')).toBeNull();
  await select(0);
  expect(line()).toContain(" 175,");
  expect(panel().textContent).toContain("已用 00:11");
  await select(2);
  expect(line()).toContain(" 35,");
  expect(panel().textContent).toContain("已用 00:33");
  await select(1);
  expect(line()).toBe(frozen);
  expect(panel().textContent).toContain("已用 00:22");
  const resumed = {
    ...vision,
    currentRate: 2,
    samples: [...vision.samples, { done: 6, rate: 2, elapsedMs: 23000 }],
    elapsedMs: 23000,
  };
  job = {
    ...job,
    converting: { status: "running", detail: "" },
    conversionsDone: 6,
    conversionsTotal: 16,
    telemetry: { ...job.telemetry, vision: resumed },
  };
  await tick();
  expect(panel().textContent).toContain("预计剩余—");
  expect(panel().textContent).toContain("2.0 块/秒");
  job = {
    ...job,
    telemetry: {
      ...job.telemetry,
      vision: { ...resumed, totalFinalized: true },
    },
  };
  await tick();
  expect(panel().textContent).toContain("约 5 秒");
});
it("updates only the subscribed document on a telemetry-only poll", async () => {
  const renders = vi.fn(),
    other = vi.fn();
  const layout = metrics(2, 1, 1000);
  job = { ...initial, telemetry: { layout } };
  vi.mocked(api.processing).mockImplementation(async () => [
    job,
    structuredClone({ ...initial, documentId: "other", telemetry: { layout } }),
  ]);
  function Library() {
    const { jobs } = useProcessing();
    renders(jobs);
    return (
      <>
        {jobs.map((row) => (
          <Profiler
            key={row.documentId}
            id={row.documentId}
            onRender={(id) => {
              if (id === "other") other();
            }}
          >
            <ProcessingMonitor placement="row" job={row} />
          </Profiler>
        ))}
        <Manager jobs={jobs} />
      </>
    );
  }
  await act(async () => root.render(<Library />));
  await expand();
  expect(renders.mock.calls.at(-1)![0][0]).not.toHaveProperty("telemetry");
  renders.mockClear();
  other.mockClear();
  job = { ...job, telemetry: { layout: { ...layout, elapsedMs: 9000 } } };
  await tick();
  expect(panel().textContent).toContain("已用 00:09");
  expect(renders).not.toHaveBeenCalled();
  expect(other).not.toHaveBeenCalled();
});

it.each(["waiting", "running"] as const)(
  "targets the selected translation while vision is %s",
  async (status) => {
    job = {
      ...initial,
      phase: "translating",
      converting: { status, detail: "" },
      translating: { status: "running", detail: "" },
    };
    await act(async () => root.render(<Probe />));
    await expand();
    const pause = () =>
      panel().querySelector<HTMLButtonElement>('[aria-label="暂停 AI 翻译"]');
    expect(pause()).toBeNull();
    expect(host.querySelector(".monitor-summary button")).toBeNull();
    await act(async () =>
      panel().querySelectorAll<HTMLButtonElement>("ol button")[2].click(),
    );
    act(() => pause()!.click());
    expect(api.controlProcessing).toHaveBeenCalledWith(
      "doc",
      "translation",
      "pause",
    );
    expect(pause()!.disabled).toBe(true);
    await act(async () => {});
  },
);

it.each([
  [
    "layout",
    "解析已暂停",
    { bookLayout: { status: "paused", pagesDone: 120, pagesTotal: 470 } },
  ],
  ["vision", "识别已暂停", { converting: { status: "running", detail: "" } }],
  ["translation", "翻译已暂停", { phase: "translating", status: "paused" }],
] as const)(
  "names paused %s while keeping the progress bar read-only",
  async (key, label, overrides) => {
    job = {
      ...initial,
      phase: "ready",
      status: "complete",
      ...overrides,
      paused: { [key]: true },
    };
    await act(async () =>
      root.render(<ProcessingMonitor job={job} placement="row" />),
    );
    expect(host.querySelector(".monitor-label")?.textContent).toBe(label);
    expect(host.querySelector("button, [data-row-action]")).toBeNull();
  },
);
