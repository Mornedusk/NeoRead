import { expect, it } from "vitest";
import {
  formatRate,
  formatTime,
  pipeline,
  sampleProcessing,
  stageTone,
  throughput,
} from "./processing-telemetry";
import type { Processing } from "@neoread/core";
const job: Processing = {
  documentId: "test",
  phase: "learning",
  status: "running",
  pagesDone: 3,
  pagesTotal: 13,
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
it("measures deltas, windowed stalls and elapsed time without inventing a starting speed", () => {
  let history = sampleProcessing(new Map(), [job], 0);
  const read = () => history.get(job.documentId)!;
  expect(read().current).toBeUndefined();
  history = sampleProcessing(history, [{ ...job, pagesDone: 7 }], 2000);
  expect(read()).toMatchObject({
    current: 2,
    average: 2,
    peak: 2,
    elapsed: 2,
    eta: 3,
  });
  for (let i = 3; i <= 40; i++)
    history = sampleProcessing(history, [{ ...job, pagesDone: 7 }], i * 1000);
  expect(read()).toMatchObject({
    current: 0,
    average: 0.1,
    peak: 2,
    elapsed: 40,
  });
  expect(read().eta).toBeUndefined();
  expect(read().samples).toHaveLength(30);
  expect(formatTime(read().eta)).toBe("计算中…");
  expect(formatTime(129.4)).toBe("2 分 10 秒");
  expect(formatTime(12)).toBe("12 秒");
  expect(formatRate("vision", 3.8)).toBe("3.8 块/秒");
  expect(formatRate("translation", 0.001)).toBe("<0.01 段/秒");
});
it("isolates document histories and discards resets, nonpositive time and interruptions", () => {
  const first = sampleProcessing(
    new Map(),
    [job, { ...job, documentId: "other" }],
    1000,
  );
  expect(first.size).toBe(2);
  for (const patch of [
    { pagesDone: 1 },
    { layoutRevision: "changed" },
    { startedAt: "later" },
    { phase: "translating" as const },
    {
      phase: "translating" as const,
      converting: { status: "running" as const, detail: "" },
    },
  ]) {
    const next = sampleProcessing(first, [{ ...job, ...patch }], 2000);
    expect(next.size).toBe(1);
    expect(next.get(job.documentId)?.samples).toHaveLength(1);
  }
  for (const time of [0, 1000, 30000])
    expect(
      sampleProcessing(first, [job], time).get(job.documentId)?.current,
    ).toBeUndefined();
  for (const status of ["paused", "failed", "waiting"] as const)
    expect(sampleProcessing(first, [{ ...job, status }], 3000).size).toBe(0);
  const unknown = { ...job, pagesTotal: 0, pagesDone: 10 };
  expect(pipeline(unknown).layout.value).toBeNull();
  expect(
    sampleProcessing(first, [unknown], 3000).get(job.documentId)?.eta,
  ).toBeUndefined();
  expect(sampleProcessing(first, [], 3000).size).toBe(0);
});

it("freezes the final measured translation profile until a new run, stage or removal", () => {
  const translating: Processing = {
    ...job,
    phase: "translating",
    translationsTotal: 10,
    translationsDone: 2,
    translationScopeKind: "chapter",
  };
  const finished: Processing = {
    ...translating,
    phase: "ready",
    status: "complete",
    translationsDone: 10,
    translationScopeKind: undefined,
  };
  let history = sampleProcessing(new Map(), [translating], 0);
  history = sampleProcessing(
    history,
    [{ ...translating, translationsDone: 8 }],
    1000,
  );
  history = sampleProcessing(history, [finished], 4000);
  const final = history.get(job.documentId)!;
  expect(final).toMatchObject({
    status: "complete",
    elapsed: 4,
    average: 2,
    peak: 6,
  });
  expect(final.current).toBeUndefined();
  expect(final.eta).toBeUndefined();
  expect(
    throughput(pipeline(finished).translation, final).points.map((p) => p.x),
  ).toEqual([20, 80, 100]);
  expect(sampleProcessing(history, [finished], 60000).get(job.documentId)).toBe(
    final,
  );
  expect(sampleProcessing(history, [], 60000).size).toBe(0);
  expect(sampleProcessing(new Map(), [finished], 60000).size).toBe(0);
  for (const patch of [{ startedAt: "next" }, { layoutRevision: "new" }])
    expect(
      sampleProcessing(history, [{ ...finished, ...patch }], 60000).size,
    ).toBe(0);
  for (const next of [translating, job]) {
    const restarted = sampleProcessing(history, [next], 5000).get(
      job.documentId,
    )!;
    expect(restarted.key).toBe(pipeline(next).current?.key);
    expect(restarted.samples).toHaveLength(1);
    expect(restarted.peak).toBeUndefined();
  }
});

it("records elapsed time but no invented speeds for recognition finished between polls", () => {
  const queued: Processing = {
    ...job,
    phase: "ready",
    status: "complete",
    conversionsDone: 0,
    conversionsTotal: 4,
    converting: { status: "queued", detail: "等待本地识别" },
  };
  const finished: Processing = {
    ...queued,
    conversionsDone: 4,
    converting: { status: "complete", detail: "本地识别完成" },
  };
  const history = sampleProcessing(new Map(), [queued], 0);
  const waiting = sampleProcessing(history, [queued], 600);
  const final = sampleProcessing(waiting, [finished], 1200).get(
    job.documentId,
  )!;
  expect(final.elapsed).toBe(1.2);
  expect(final.average).toBeUndefined();
  expect(final.peak).toBeUndefined();
  expect(throughput(pipeline(finished).vision, final)).toEqual({
    progress: 100,
    points: [],
  });
});
