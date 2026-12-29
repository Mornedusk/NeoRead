// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Document as Paper, Processing } from "@neoread/core";
import { api } from "@neoread/api";
import { toast } from "sonner";
import { TaskManager } from "./TaskManager";
import { TaskSlot } from "./TaskSlot";
import { ProcessingMonitor } from "./ProcessingStatus";
import {
  refreshProcessing,
  useProcessing,
  useTaskCenter,
} from "./processing-center";

vi.mock("@neoread/api", () => ({
  api: {
    processing: vi.fn(),
    setAssistance: vi.fn(),
    controlProcessing: vi.fn(),
    localEngine: vi.fn(),
  },
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));
const docs = ["A", "B", "C", "D", "E", "F"].map(
  (id) => ({ id, title: "文献" + id }) as Paper,
);
const layout: Processing = {
  documentId: "A",
  enabled: true,
  status: "running",
  phase: "learning",
  incomplete: false,
  pagesDone: 12,
  pagesTotal: 36,
  translationsDone: 0,
  translationsTotal: 0,
  detail: "",
  updatedAt: "",
};
const metric = (rate: number) => ({
  runId: "run" + rate,
  startedAt: "2026-12-28T00:00:00Z",
  elapsedMs: 5500,
  currentRate: rate,
  averageRate: rate,
  peakRate: rate,
  totalFinalized: true,
  samples: [
    { done: 0, rate: 0, elapsedMs: 0 },
    { done: 10, rate, elapsedMs: 5500 },
  ],
});
const text: Processing = {
  ...layout,
  documentId: "B",
  phase: "translating",
  translationsDone: 20,
  translationsTotal: 100,
  startedAt: "2026-12-28T00:00:00Z",
};
const parallel: Processing = {
  ...text,
  converting: { status: "running", detail: "" },
  conversionsDone: 18,
  conversionsTotal: 40,
  telemetry: { vision: metric(2), translation: metric(4) },
};
const done: Processing = {
  ...layout,
  status: "complete",
  phase: "ready",
  pagesDone: 36,
};
const fallback: Processing = {
  ...done,
  converting: { status: "complete", detail: "部分内容识别失败" },
  conversionsDone: 4391,
  conversionsTotal: 4401,
  conversionsFailed: 10,
};
const openDocument = vi.fn(),
  openSettings = vi.fn();
let rows: Processing[], host: HTMLDivElement, root: Root;
type View = "tabs" | "library" | "reader" | "immersive";
function Window({
  view,
  documents = docs,
}: {
  view: View;
  documents?: Paper[];
}) {
  const { jobs } = useProcessing(documents);
  return (
    <>
      <TaskSlot placement="library" />
      {view !== "library" && <TaskSlot placement={view} />}
      <TaskManager
        documents={documents}
        jobsById={new Map(jobs.map((j) => [j.documentId, j]))}
        tabsShown={view === "tabs"}
        reading={view === "reader" || view === "immersive"}
        openDocument={openDocument}
        openSettings={openSettings}
      />
      <main>
        <input />
        {jobs.map((j) => (
          <ProcessingMonitor
            key={j.documentId}
            placement={view === "library" ? "cover" : "reader"}
            job={j}
          />
        ))}
      </main>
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
  rows = [layout, parallel, { ...layout, documentId: "C", status: "queued" }];
  vi.mocked(api.processing).mockImplementation(async () => rows);
  const active = { device: "gpu", slots: 8 };
  vi.mocked(api.localEngine).mockResolvedValue({
    phase: "ready",
    devices: [{ id: "gpu", name: "RTX 4060" }],
    active,
    effective: active,
    inFlight: 6,
  } as Awaited<ReturnType<typeof api.localEngine>>);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const render = (view: View = "library", documents = docs) =>
  act(async () => root.render(<Window view={view} documents={documents} />));
const query = (selector: string) =>
  document.querySelector<HTMLButtonElement>(selector)!;
const panel = () => query("[role=region][aria-labelledby=task-heading]");
const toggle = () => query(".task-toggle");
const click = (selector: string) => act(async () => query(selector).click());
const tick = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
const escape = (target: EventTarget = document, isComposing = false) =>
  act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        key: "Escape",
        isComposing,
      }),
    );
  });
const refresh = () =>
  act(async () => {
    await refreshProcessing();
  });
const titles = () =>
  [...document.querySelectorAll(".task-title")].map((t) => t.textContent);

it("counts documents once, compares two charts and moves only the button between views", async () => {
  await render();
  expect(toggle().textContent).toBe("3");
  expect(toggle().title).toContain("运行 2 篇，排队 1 篇");
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  expect(api.localEngine).not.toHaveBeenCalled();
  await click(".task-toggle");
  const region = panel();
  expect(region.id).toBe(toggle().getAttribute("aria-controls"));
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement).toBe(query("#task-heading"));
  expect(region.querySelector(".task-details")).toBeNull();
  await click('[aria-label="展开文献A"]');
  expect(region.textContent).toContain("2 运行 · 1 排队");
  expect(region.textContent).toContain("本地识别 · RTX 4060 · 6/8 槽");
  expect(query(".task-title").disabled).toBe(true);
  expect(query(".task-title").title).toBe("解析完成后可打开");
  await click('[aria-label="文献B"] li:nth-child(2) button');
  expect(region.querySelectorAll(".monitor-chart")).toHaveLength(2);
  expect(region.textContent).toContain("约 11 秒");
  await click('[aria-label="文献B"] li:nth-child(3) button');
  expect(region.textContent).toContain("4.0 块/秒");
  await click('[aria-label="文献B"] .task-title');
  expect(openDocument).toHaveBeenCalledWith(docs[1]);
  rows.reverse();
  await refresh();
  expect(titles()).toEqual(["文献A", "文献B", "文献C"]);
  for (const view of ["tabs", "reader", "immersive", "library"] as const) {
    await render(view);
    expect(document.querySelectorAll(".task-toggle")).toHaveLength(1);
    expect(toggle().parentElement?.dataset.placement).toBe(view);
    expect(panel()).toBe(region);
    expect(region.querySelectorAll(".monitor-chart")).toHaveLength(2);
    await click("main");
  }
  await click(".task-engine");
  expect(openSettings).toHaveBeenCalledWith({
    tab: "engine",
    anchor: "settings-engine-hardware",
  });
  await escape(query("input"));
  await escape(document, true);
  expect(panel()).toBe(region);
  await escape();
  expect(panel()).toBeNull();
  expect(document.activeElement).toBe(toggle());
  expect(vi.mocked(api.localEngine).mock.calls[0][0]?.aborted).toBe(true);
});

it("returns focus to the pulse button when it toggles the panel closed", async () => {
  await render();
  await click(".task-toggle");
  expect(document.activeElement).toBe(query("#task-heading"));
  await click(".task-toggle");
  expect(panel()).toBeNull();
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(toggle());
});

it.each([
  ["library", 750],
  ["reader", 420],
] as const)(
  "keeps the %s exit passive and the frozen round accessible from the pulse button",
  async (view, delay) => {
    rows = [layout];
    await render(view);
    rows = [{ ...done, telemetry: { layout: metric(3) } }];
    await tick(1200);
    await tick(delay - 1);
    await click("[data-leaving=true] [role=progressbar]");
    expect(panel()).toBeNull();
    await tick(1);
    expect(query("main .monitor-summary")).toBeNull();
    await click(".task-toggle");
    await click('[data-frozen] [aria-label="展开文献A"]');
    expect(query("[data-frozen] .monitor-chart")).toBeTruthy();
    expect(panel().textContent).toContain("峰值 3.0 页/秒");
    await escape();
    expect(document.activeElement).toBe(toggle());
  },
);

it("waits for independent recognition, flashes for three seconds, reopens and clears locally", async () => {
  rows = [parallel, done];
  await render();
  rows = [
    { ...parallel, status: "complete", phase: "ready", translationsDone: 100 },
    done,
  ];
  await tick(1200);
  expect(toggle().textContent).toBe("1");
  rows = [
    {
      ...rows[0],
      conversionsDone: 40,
      converting: { status: "complete", detail: "" },
    },
    done,
  ];
  await tick(1200);
  expect(toggle().title).toContain("全部完成");
  await tick(2999);
  expect(toggle().title).toContain("全部完成");
  await tick(1);
  expect(toggle().title).toContain("本次完成 1 篇");
  await click(".task-toggle");
  await click('[aria-label="展开文献B"]');
  await click('[aria-label="关闭处理任务"]');
  await click(".task-toggle");
  expect(panel().textContent).toContain("峰值 2.0 块/秒");
  await click(".task-group button");
  await refresh();
  expect(panel().textContent).toContain("当前没有处理任务");
  expect(api.setAssistance).not.toHaveBeenCalled();
  expect(api.controlProcessing).not.toHaveBeenCalled();
});

it("groups actionable faults above OCR, targets waiting translations and reports a partial retry", async () => {
  rows = [
    layout,
    { ...text, status: "waiting", waitReason: "authentication" },
    { ...text, documentId: "C", status: "paused", enabled: false },
    { ...text, documentId: "D", status: "waiting", waitReason: "ocr" },
    { ...text, documentId: "E", status: "failed" },
    { ...layout, documentId: "F", status: "failed" },
  ];
  await render();
  expect(toggle().dataset.tone).toBe("critical");
  await click(".task-toggle");
  expect(titles()).toEqual([
    "文献B",
    "文献E",
    "文献F",
    "文献A",
    "文献D",
    "文献C",
  ]);
  expect(panel().querySelectorAll('[aria-label="前往 AI 设置"]')).toHaveLength(
    1,
  );
  expect(panel().textContent).toContain("等待本地文字识别");
  expect(query('[aria-label="前往 AI 设置"]').textContent).toBe("设置");
  expect(
    panel().querySelector('[aria-label="暂停 AI 翻译"]')?.textContent,
  ).toBe("暂停");
  await click('[aria-label="批量操作"]');
  expect(query("[role=menu]").textContent).toContain("继续已暂停任务（1）");
  expect(query("[role=menu]").textContent).toContain("重试可重试失败项（2）");
  await escape(query("[role=menu]"));
  expect(panel()).toBeTruthy();
  await tick(250);
  await click('[aria-label="批量操作"]');
  vi.mocked(api.controlProcessing).mockRejectedValueOnce(new Error("offline"));
  await click("[role=menuitem]:last-child");
  expect(vi.mocked(api.controlProcessing).mock.calls).toEqual([
    ["E", "translation", "retry"],
    ["F", "layout", "retry"],
  ]);
  expect(toast.warning).toHaveBeenCalledWith("成功 1 · 跳过 0 · 失败 1");
  await tick(250);
  await click('[aria-label="批量操作"]');
  await click("[role=menuitem]:nth-child(2)");
  expect(api.controlProcessing).toHaveBeenLastCalledWith(
    "C",
    "translation",
    "resume",
  );
});

it.each(["queued", "running"] as const)(
  "pauses and resumes %s recognition without treating blocked OCR as an assistant fault",
  async (status) => {
    const ocr: Processing = {
      ...parallel,
      status: "waiting",
      waitReason: "ocr",
      translating: { status: "waiting", detail: "等待本地文字识别" },
      converting: { status, detail: "" },
    };
    rows = [ocr];
    await render();
    await click(".task-toggle");
    expect(query('[aria-label="暂停本地识别"]').title).toBe("暂停本地识别");
    expect(query("main button")).toBeNull();
    rows = [
      {
        ...ocr,
        paused: { vision: true },
        converting: { status: "paused", detail: "识别已暂停" },
      },
    ];
    await click('[aria-label="暂停本地识别"]');
    expect(api.controlProcessing).toHaveBeenCalledExactlyOnceWith(
      "B",
      "vision",
      "pause",
    );
    expect(query(".task-alert")).toBeNull();
    expect(query(".task-group h3").textContent).toBe("已暂停（1）");
    expect(query(".task-row [aria-current=step]").textContent).toBe(
      "公式已暂停",
    );
    expect(query("main .monitor-label").textContent).toBe("识别已暂停");
    expect(query("main button")).toBeNull();
    expect(query('[aria-label="继续本地识别"]').title).toBe("继续本地识别");
    await click(".task-row li:nth-child(3) button");
    expect(query(".monitor-speed").textContent).toBe("识别已暂停");
    expect(panel().textContent).not.toContain("等待本地文字识别");
    expect(query('[aria-label="前往 AI 设置"]')).toBeNull();
    expect(query('[aria-label="继续 AI 翻译"]')).toBeNull();
    await click(".task-row li:nth-child(2) button");
    rows = [ocr];
    await click('[aria-label="继续本地识别"]');
    expect(api.controlProcessing).toHaveBeenLastCalledWith(
      "B",
      "vision",
      "resume",
    );
    expect(query(".task-group h3").textContent).toBe("进行中（1）");
    expect(panel().textContent).toContain("等待本地文字识别");
  },
);

it("keeps an independently running translation active and exposes recognition on its chip", async () => {
  rows = [
    {
      ...parallel,
      paused: { vision: true },
      converting: { status: "paused", detail: "识别已暂停" },
    },
  ];
  await render();
  await click(".task-toggle");
  expect(query(".task-group h3").textContent).toBe("进行中（1）");
  expect(query('[aria-label="暂停 AI 翻译"]').title).toBe("暂停 AI 翻译");
  await click(".task-row li:nth-child(2) button");
  await click('[aria-label="继续本地识别"]');
  expect(api.controlProcessing).toHaveBeenCalledExactlyOnceWith(
    "B",
    "vision",
    "resume",
  );
});

it.each(["pause", "resume"] as const)(
  "batches %s by stage, serializing both writes on one document alongside another",
  async (command) => {
    const paused = command === "resume";
    const job: Processing = paused
      ? {
          ...parallel,
          status: "paused",
          enabled: false,
          paused: { vision: true, translation: true },
          converting: { status: "paused", detail: "识别已暂停" },
        }
      : parallel;
    rows = [
      {
        ...job,
        bookLayout: {
          status: paused ? "paused" : "running",
          pagesDone: 30,
          pagesTotal: 400,
        },
      },
      {
        ...job,
        documentId: "C",
        converting: undefined,
        paused: paused ? { translation: true } : undefined,
      },
    ];
    await render();
    await click(".task-toggle");
    await click('[aria-label="批量操作"]');
    expect(query("[role=menuitem]").textContent).toBe(
      paused ? "继续已暂停任务（4）" : "暂停可暂停任务（4）",
    );
    await click("[role=menuitem]");
    expect(vi.mocked(api.controlProcessing).mock.calls).toEqual([
      ["B", "layout", command],
      ["C", "translation", command],
      ["B", "vision", command],
      ["B", "translation", command],
    ]);
    expect(toast.success).toHaveBeenCalledWith("成功 4 · 跳过 0 · 失败 0");
    expect(useTaskCenter.getState().locks.size).toBe(0);
  },
);

it("retains stale data, locks writes until retry, and never celebrates a removal", async () => {
  rows = [text];
  await render();
  await click(".task-toggle");
  vi.mocked(api.processing).mockRejectedValueOnce(new Error("offline"));
  await tick(1200);
  expect(panel().textContent).toContain("进度更新失败");
  expect(query('.task-row [aria-label="暂停 AI 翻译"]').disabled).toBe(true);
  await click(".task-error button");
  expect(query('.task-row [aria-label="暂停 AI 翻译"]').disabled).toBe(false);
  await render("library", []);
  expect(useTaskCenter.getState().completed).toBe(false);
  expect(panel().textContent).toContain("当前没有处理任务");
});

it("keeps an expanded round when it moves groups and separates subsequent retranslation samples", async () => {
  rows = [{ ...text, telemetry: { translation: metric(1) } }, layout];
  await render();
  await click(".task-toggle");
  await click('[aria-label="展开文献B"]');
  const row = query('[aria-label="文献B"]');
  const finish = {
    ...text,
    phase: "ready" as const,
    status: "complete" as const,
    translationsDone: 100,
  };
  rows = [{ ...finish, telemetry: { translation: metric(2) } }, layout];
  await tick(1200);
  expect(query("[data-frozen]")).toBe(row);
  expect(row.textContent).toContain("峰值 2.0 块/秒");
  expect(toggle().textContent).toBe("1");
  rows = [{ ...text, telemetry: { translation: metric(3) } }, layout];
  await tick(1200);
  await click('[aria-label="展开文献B"]');
  expect(
    query('.task-row:not([data-frozen])[aria-label="文献B"]').textContent,
  ).toContain("峰值 3.0 块/秒");
  rows = [{ ...finish, telemetry: { translation: metric(4) } }, done];
  await tick(1200);
  expect(row.textContent).toContain("峰值 2.0 块/秒");
  expect(panel().textContent).toContain("峰值 4.0 块/秒");
  expect(panel().querySelectorAll(".monitor-chart")).toHaveLength(2);
});

it("keeps historical image fallbacks off covers and out of the task center", async () => {
  rows = [fallback];
  await render();
  expect(query(".cover-processing")).toBeNull();
  expect(toggle().title).toContain("空闲");
  expect(query(".task-alert")).toBeNull();
  await click(".task-toggle");
  expect(panel().textContent).toContain("当前没有处理任务");
  rows = [fallback, text];
  await refresh();
  rows = [fallback, { ...done, documentId: "B" }];
  await tick(1200);
  expect(toggle().title).toContain("全部完成");
  expect(titles()).toEqual(["文献B"]);
});

it("counts only pending blocks and archives image fallbacks without a success flash", async () => {
  rows = [
    {
      ...fallback,
      converting: { status: "running", detail: "" },
      conversionsDone: 4371,
      telemetry: { vision: metric(2) },
    },
  ];
  await render();
  expect(query(".cover-processing").dataset.tone).toBe("agent");
  expect(toggle().title).toContain("运行 1 篇");
  await click(".task-toggle");
  await click('[aria-label="展开文献A"]');
  expect(query(".task-group h3").textContent).toBe("进行中（1）");
  expect(query(".task-details").textContent).toContain("剩余 20 块");
  expect(query(".task-details").textContent).toContain("未识别 10 块");
  expect(query(".task-measure").textContent).toContain("约 10 秒");
  rows = [fallback];
  await tick(1200);
  expect(query(".cover-processing[data-leaving=true]").dataset.tone).toBe(
    "attention",
  );
  expect(toggle().title).toContain("本次完成 1 篇");
  expect(query(".task-alert")).toBeNull();
  expect(query(".task-group h3").textContent).toBe("本次已完成（1）");
  expect(query(".task-measure").textContent).toContain("4391/4401 块");
  expect(query(".task-measure").textContent).toContain("已保留原图 10 块");
  expect(query(".task-details").textContent).toContain(
    "未识别 10 块（已保留原图）",
  );
  expect(panel().textContent).not.toContain("剩余 10 块");
  await tick(750);
  expect(query(".cover-processing")).toBeNull();
  expect(query(".task-group button").textContent).toBe("清空本次已完成");
  await click(".task-group button");
  await refresh();
  expect(panel().textContent).toContain("当前没有处理任务");
});

it("never flashes on pause, total recognition failure or a disconnected transition", async () => {
  rows = [text];
  await render();
  rows = [{ ...text, status: "paused", enabled: false }];
  await tick(1200);
  expect(toggle().title).toContain("已暂停");
  rows = [parallel];
  await refresh();
  rows = [
    { ...fallback, documentId: "B", conversionsDone: 0, conversionsTotal: 10 },
  ];
  await tick(1200);
  expect(toggle().dataset.tone).toBe("critical");
  await click(".task-toggle");
  expect(query(".task-group h3").textContent).toBe("待处理（1）");
  expect(panel().textContent).toContain("识别失败");
  expectAction("重试", "重试识别");
  await click('[aria-label="重试识别"]');
  expect(api.controlProcessing).toHaveBeenCalledExactlyOnceWith(
    "B",
    "vision",
    "retry",
  );
  rows = [text];
  await refresh();
  vi.mocked(api.processing).mockRejectedValueOnce(new Error("offline"));
  await tick(1200);
  rows = [{ ...done, documentId: "B" }];
  await tick(1200);
  expect(useTaskCenter.getState().completed).toBe(false);
});

function expectAction(text: string, label: string) {
  const buttons = panel().querySelectorAll<HTMLButtonElement>(
    ".task-line [data-row-action]",
  );
  expect(buttons).toHaveLength(1);
  const [button] = buttons;
  expect(button.title).toBe(label);
  expect(button.getAttribute("aria-label")).toBe(label);
  expect(button.textContent).toBe(text);
  expect(button.querySelector("svg.size-3")).toBeTruthy();
  expect(button.nextElementSibling?.hasAttribute("aria-expanded")).toBe(true);
}

const bookLayout = {
  status: "running",
  pagesDone: 120,
  pagesTotal: 470,
} as const;
const cases: [string, Processing, "layout" | "translation"][] = [
  ["initial layout", layout, "layout"],
  [
    "reparse",
    { ...text, reparsing: true, pagesDone: 120, pagesTotal: 470 },
    "layout",
  ],
  ["book layout", { ...done, bookLayout }, "layout"],
  ["running", text, "translation"],
  [
    "queued",
    { ...text, status: "queued", startedAt: undefined },
    "translation",
  ],
  [
    "waiting on OCR",
    { ...text, status: "waiting", waitReason: "ocr" },
    "translation",
  ],
  ["alongside book layout", { ...text, bookLayout }, "translation"],
  [
    "chapter",
    {
      ...text,
      chapter: { fromPage: 5, toPage: 10 },
      translationScopeKind: "chapter",
    },
    "translation",
  ],
  [
    "paragraph",
    {
      ...text,
      enabled: false,
      translationBlocks: ["p1"],
      translationScopeKind: "paragraph",
      manualTranslation: true,
    },
    "translation",
  ],
];
it.each(cases)(
  "targets a single visible pause and resume button for %s",
  async (_, job, stage) => {
    rows = [job];
    await render();
    await click(".task-toggle");
    if (stage === "translation" && job.bookLayout) {
      expectAction("暂停", "暂停版面解析");
      await click(".task-row li:nth-child(3) button");
    }
    const name = stage === "layout" ? "版面解析" : " AI 翻译";
    expectAction("暂停", "暂停" + name);
    rows = [
      {
        ...job,
        paused: { [stage]: true },
        ...(stage === "layout" && job.bookLayout
          ? { bookLayout: { ...job.bookLayout, status: "paused" } }
          : { status: "paused" }),
      },
    ];
    await click(".task-line [data-row-action]");
    expectAction("继续", "继续" + name);
    if (job.reparsing) {
      expect(query("[aria-current=step]").textContent).toBe("版面已暂停");
      expect(panel().textContent).toContain("120/470");
    }
    rows = [job];
    await click(".task-line [data-row-action]");
    expect(vi.mocked(api.controlProcessing).mock.calls).toEqual([
      [job.documentId, stage, "pause"],
      [job.documentId, stage, "resume"],
    ]);
    expect(api.setAssistance).not.toHaveBeenCalled();
  },
);

it("only toggles recognition at 10% when translation was already paused", async () => {
  const job: Processing = {
    ...parallel,
    status: "paused",
    paused: { translation: true },
    conversionsDone: 4,
  };
  rows = [job];
  await render();
  await click(".task-toggle");
  expect(query("[aria-current=step]").textContent).toBe("公式10%");
  expectAction("暂停", "暂停本地识别");
  rows = [{ ...job, paused: { vision: true, translation: true } }];
  await click(".task-line [data-row-action]");
  expectAction("继续", "继续本地识别");
  rows = [job];
  await click(".task-line [data-row-action]");
  expect(vi.mocked(api.controlProcessing).mock.calls).toEqual([
    ["B", "vision", "pause"],
    ["B", "vision", "resume"],
  ]);
  expect(api.setAssistance).not.toHaveBeenCalled();
  await click(".task-row li:nth-child(3) button");
  expectAction("继续", "继续 AI 翻译");
});
