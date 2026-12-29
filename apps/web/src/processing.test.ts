import { expect, it } from "vitest";
import {
  formatRate,
  formatTime,
  pipeline,
  stageTone,
  throughput,
  translationWait,
} from "./processing-telemetry";
import type { Processing } from "@neoread/core";
const job: Processing = {
  documentId: "test",
  phase: "learning",
  status: "running",
  pagesDone: 3,
  pagesTotal: 13,
  enabled: true,
  incomplete: false,
  translationsDone: 0,
  translationsTotal: 0,
  detail: "",
  updatedAt: "",
};
it("distinguishes measured stages, parallel vision and independent book layout", () => {
  const initial = pipeline(job);
  expect(initial.current).toBe(initial.layout);
  expect(initial.layout.value).toBeCloseTo(300 / 13);
  expect(initial.translation.status).toBe("queued");
  for (const status of ["running", "waiting", "failed"] as const) {
    const flow = pipeline({
      ...job,
      phase: "translating",
      status,
      translationsDone: 92,
      translationsTotal: 183,
    });
    expect(flow.layout.status).toBe("complete");
    expect(flow.current).toBe(flow.translation);
    expect(flow.translation.status).toBe(status);
    expect(flow.translation.value).toBeCloseTo(9200 / 183);
  }
  const vision = pipeline({
    ...job,
    phase: "translating",
    converting: { status: "running", detail: "" },
    conversionsTotal: 7,
    conversionsDone: 2,
  });
  expect(vision.current).toBe(vision.vision);
  expect(vision.translation.status).toBe("running");
  const book = pipeline({
    ...job,
    status: "complete",
    phase: "ready",
    bookLayout: { status: "running", pagesTotal: 120, pagesDone: 10 },
  });
  expect(book.current?.done).toBe(10);
  expect(book.current?.total).toBe(120);
  expect(stageTone(book.layout)).toBe("reading");
  expect(stageTone(vision.vision)).toBe("agent");
  expect(stageTone(vision.translation)).toBe("attention");
  expect(stageTone(vision.layout)).toBe("positive");
  expect(stageTone({ ...book.layout, status: "failed" })).toBe("critical");
});
it("tracks full layout publication separately from the translation queue and book layout", () => {
  const restart: Processing = {
    ...job,
    phase: "translating",
    retranslating: true,
    reparsing: true,
    pagesTotal: 470,
    bookLayout: { status: "complete", pagesDone: 470, pagesTotal: 470 },
  };
  for (const status of ["queued", "running", "failed"] as const) {
    const pagesDone = status === "queued" ? 0 : 87;
    const flow = pipeline({ ...restart, status, pagesDone });
    expect(flow.current).toBe(flow.layout);
    expect(flow.layout).toMatchObject({ status, done: pagesDone, total: 470 });
    expect(flow.vision).toMatchObject({
      status: "waiting",
      stateLabel: "等待版面",
    });
    expect(flow.translation.status).toBe("queued");
  }
  const ready = pipeline({
    ...restart,
    reparsing: false,
    pagesDone: 470,
    converting: { status: "queued", detail: "" },
  });
  expect(ready.current).toBe(ready.vision);
  expect(ready.layout.status).toBe("complete");
  const paused = pipeline({ ...restart, status: "paused", enabled: false });
  expect(paused.current).toBe(paused.layout);
  expect(paused.layout.stateLabel).toBe("已暂停");
  expect(paused.commands).toEqual({ layout: "resume" });
});

it("formats time and per-stage speed", () => {
  expect(formatTime(129.4)).toBe("2 分 10 秒");
  expect(formatRate("vision", 3.8)).toBe("3.8 块/秒");
  expect(formatRate("translation", 0.001)).toBe("<0.01 块/秒");
});

it("reprojects every absolute sample when the book grows, including a stall", () => {
  const samples = [0, 100, 340, 619, 619].map((done, i) => ({
    elapsedMs: i * 1000,
    done,
    rate: i === 4 ? 0 : i,
  }));
  const vision = {
    runId: "book",
    startedAt: "2026-12-28T00:00:00Z",
    samples,
    elapsedMs: 4000,
    currentRate: 0,
    averageRate: 154.75,
    peakRate: 3,
    totalFinalized: false,
  };
  const project = (conversionsTotal: number) =>
    throughput(
      pipeline({
        ...job,
        conversionsTotal,
        conversionsDone: 619,
        converting: { status: "running", detail: "" },
        telemetry: { vision },
      }).vision,
    );
  const before = project(998),
    after = project(2168);
  expect(before.progress).toBeCloseTo(62.02);
  expect(after.points.map((p) => p.x)).toEqual(
    samples.map((p) => (100 * p.done) / 2168),
  );
  expect(after.points.map((p) => p.y)).toEqual(before.points.map((p) => p.y));
  expect(after.points.at(-1)?.y).toBe(100);
  expect(throughput(pipeline(job).layout).points).toEqual([]);
});

it("classifies real lanes independently of policy, placeholders and stale translation states", () => {
  const text = {
    ...job,
    phase: "translating" as const,
    startedAt: "2026-12-28T01:00:00Z",
    translating: { status: "running" as const, detail: "" },
  };
  expect(pipeline(job).participating.map((s) => s.key)).toEqual(["layout"]);
  expect(pipeline({ ...job, status: "failed" })).toMatchObject({
    active: false,
    needsAttention: true,
    commands: { layout: "retry" },
  });
  expect(pipeline(text).commands).toEqual({ translation: "pause" });
  expect(
    pipeline({ ...text, enabled: false, translationBlocks: ["p"] }),
  ).toMatchObject({ active: true, commands: { translation: "pause" } });
  expect(pipeline({ ...text, status: "paused", enabled: false })).toMatchObject(
    { active: false, paused: true, commands: { translation: "resume" } },
  );
  expect(
    pipeline({ ...text, status: "paused", manualTranslation: true }),
  ).toMatchObject({
    active: false,
    paused: false,
    settled: true,
    commands: { translation: "start" },
  });
  expect(
    pipeline({ ...text, status: "waiting", waitReason: "ocr" }),
  ).toMatchObject({
    active: true,
    needsAttention: false,
    commands: { translation: "pause" },
  });
  expect(
    pipeline({ ...text, status: "waiting", waitReason: "authentication" }),
  ).toMatchObject({
    active: false,
    needsAttention: true,
    commands: { translation: "settings" },
  });
  expect(
    pipeline({ ...text, status: "failed", translationScopeKind: "chapter" })
      .commands,
  ).toEqual({ translation: "retry" });
  expect(pipeline({ ...text, reparsing: true }).commands).toEqual({
    layout: "pause",
  });
});

it("treats book layout and recognition as independent lanes with stage-specific retries", () => {
  const ready = {
    ...job,
    phase: "ready" as const,
    status: "complete" as const,
  };
  expect(
    pipeline({
      ...ready,
      bookLayout: { status: "failed", pagesDone: 0, pagesTotal: 1 },
    }),
  ).toMatchObject({ failed: true, commands: { layout: "retry" } });
  expect(
    pipeline({ ...ready, converting: { status: "waiting", detail: "" } }),
  ).toMatchObject({ needsAttention: false, settled: false, commands: {} });
  expect(
    pipeline({ ...ready, converting: { status: "running", detail: "" } }),
  ).toMatchObject({
    active: true,
    settled: false,
    commands: { vision: "pause" },
  });
});

it("keeps an OCR-dependent translation pausable without an assistant warning", () => {
  const waiting: Processing = {
    ...job,
    phase: "translating",
    status: "waiting",
    startedAt: "2026-12-28T00:00:00Z",
    translating: { status: "waiting", detail: "等待本地文字识别" },
    waitReason: "ocr",
    converting: { status: "paused", detail: "识别已暂停" },
    paused: { vision: true },
  };
  expect(translationWait(waiting)).toBe("ocr");
  const flow = pipeline(waiting);
  expect(flow.current).toBe(flow.vision);
  expect(flow).toMatchObject({
    active: false,
    paused: true,
    tracked: true,
    needsAttention: false,
    translation: { stateLabel: "识别已暂停", detail: undefined },
  });
  expect(flow.commands).toEqual({ vision: "resume", translation: "pause" });
  const resumed = pipeline({
    ...waiting,
    paused: undefined,
    converting: { status: "queued", detail: "" },
  });
  expect(resumed.active).toBe(true);
  expect(resumed.translation.stateLabel).toBe("等待本地文字识别");
  expect(resumed.commands).toEqual({ vision: "pause", translation: "pause" });
});

it("controls published recognition independently of the main queue and scoped translation", () => {
  const paused: Processing = {
    ...job,
    phase: "ready",
    status: "complete",
    converting: { status: "paused", detail: "" },
  };
  const flow = pipeline(paused);
  expect(flow.current).toBe(flow.vision);
  expect(flow.paused).toBe(true);
  expect(flow.commands).toEqual({ vision: "resume" });
  expect(pipeline({ ...paused, reparsing: true }).commands).toEqual({});
  expect(pipeline(job).commands).toEqual({ layout: "pause" });
  const parallel = pipeline({
    ...paused,
    phase: "translating",
    status: "running",
    translationScopeKind: "chapter",
  });
  expect(parallel.current).toBe(parallel.translation);
  expect(parallel.active).toBe(true);
  expect(parallel.commands).toEqual({ vision: "resume", translation: "pause" });
});

const recognition: Processing = {
  ...job,
  phase: "ready",
  status: "complete",
  converting: { status: "complete", detail: "部分内容识别失败" },
  conversionsTotal: 4401,
  conversionsDone: 4391,
  conversionsFailed: 10,
};

it.each(["queued", "running"] as const)(
  "keeps %s recognition active while counting terminal blocks separately",
  (status) => {
    const flow = pipeline({
      ...recognition,
      converting: { status, detail: "" },
      conversionsDone: 4381,
    });
    expect(flow).toMatchObject({
      active: true,
      failed: false,
      needsAttention: false,
      vision: { status, partial: false, failed: 10, remaining: 10 },
    });
    expect(flow.current).toBe(flow.vision);
    expect(flow.commands).toEqual({ vision: "pause" });
    expect(stageTone(flow.vision)).toBe("agent");
    expect(flow.layout.failed).toBe(0);
    expect(flow.translation.failed).toBe(0);
  },
);

it("settles completed image fallbacks without tracking them as faults", () => {
  const flow = pipeline(recognition);
  expect(flow).toMatchObject({
    vision: {
      status: "complete",
      partial: true,
      failed: 10,
      remaining: 0,
      stateLabel: "部分未识别",
      detail: "10 块未识别，已保留原图",
    },
    active: false,
    failed: false,
    needsAttention: false,
    settled: true,
    tracked: false,
    current: undefined,
  });
  expect(stageTone(flow.vision)).toBe("attention");
  const restart = pipeline({
    ...recognition,
    reparsing: true,
    status: "running",
  });
  expect(restart.vision).toMatchObject({ failed: 0, partial: false });
});

it("flags recognition when every block failed without exposing a main retry", () => {
  const flow = pipeline({
    ...recognition,
    conversionsTotal: 10,
    conversionsDone: 0,
  });
  expect(flow).toMatchObject({
    vision: {
      status: "failed",
      stateLabel: "识别失败",
      partial: false,
      failed: 10,
      remaining: 0,
    },
    failed: true,
    needsAttention: true,
    settled: false,
    tracked: true,
    commands: { vision: "retry" },
  });
  expect(flow.current).toBe(flow.vision);
  expect(stageTone(flow.vision)).toBe("critical");
});

it("prioritizes active work, then paused layout, recognition and translation", () => {
  const all: Processing = {
    ...job,
    phase: "translating",
    status: "queued",
    paused: { layout: true, vision: true, translation: true },
    bookLayout: { status: "paused", pagesDone: 120, pagesTotal: 470 },
    converting: { status: "running", detail: "" },
    translating: { status: "waiting", detail: "" },
    manualTranslation: true,
    translationBlocks: ["p1"],
    enabled: false,
  };
  const flow = pipeline(all);
  expect(flow.current).toBe(flow.layout);
  expect(flow.commands).toEqual({
    layout: "resume",
    vision: "resume",
    translation: "resume",
  });
  expect(flow.needsAttention).toBe(false);
  expect(flow.steps.map((s) => s.stateLabel)).toEqual([
    "已暂停",
    "已暂停",
    "已暂停",
  ]);
  expect(pipeline({ ...all, bookLayout: undefined }).current?.key).toBe(
    "vision",
  );
  expect(
    pipeline({ ...all, paused: { layout: true, translation: true } }).current
      ?.key,
  ).toBe("vision");
});
