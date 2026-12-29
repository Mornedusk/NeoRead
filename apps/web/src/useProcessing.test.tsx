// @vitest-environment jsdom
import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "@neoread/api";
import type { Processing } from "@neoread/core";
import {
  useProcessing,
  refreshProcessing,
  useTaskCenter,
  clearCompleted,
  runBatch,
  runTask,
} from "./processing-center";

const completed: Processing = {
  documentId: "one",
  phase: "ready",
  status: "complete",
  pagesDone: 1,
  pagesTotal: 1,
  enabled: true,
  incomplete: false,
  translationsDone: 1,
  translationsTotal: 1,
  detail: "",
  updatedAt: "2026-10-01T00:00:00Z",
};
let rows: Processing[];
let root: Root;
const commits = vi.fn<(state: ReturnType<typeof useProcessing>) => void>();
const fetchProcessing = vi.fn<typeof fetch>();
function Probe() {
  const state = useProcessing();
  useLayoutEffect(() => {
    commits(state);
  });
  return null;
}
const latest = () => commits.mock.calls.at(-1)![0];
const mount = () => act(async () => root.render(<Probe />));
const tick = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
async function visible(value: boolean) {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(
    value ? "visible" : "hidden",
  );
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  root = createRoot(document.createElement("div"));
  rows = [completed];
  commits.mockClear();
  fetchProcessing.mockReset().mockImplementation(async (url) => {
    expect(url).toBe("/api/processing");
    return Response.json(rows);
  });
  vi.stubGlobal("fetch", fetchProcessing);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("keeps checking an idle library without committing unchanged snapshots", async () => {
  rows = Array.from({ length: 518 }, (_, i) => ({
    ...completed,
    documentId: String(i),
  }));
  await mount();
  // Flush each interval separately so React cannot batch unrelated polls together.
  for (let i = 0; i < 50; i++) await tick(1200);
  const counts = {
    requests: fetchProcessing.mock.calls.length,
    commits: commits.mock.calls.length,
  };
  expect(latest().jobs).toHaveLength(518);
  expect(counts).toEqual({ requests: 7, commits: 2 });
});

it("discovers a new queued task at idle cadence, then tracks progress every 1.2 seconds", async () => {
  rows = [];
  await mount();
  rows = [{ ...completed, phase: "learning", status: "queued" }];
  await tick(10_000);
  expect(latest().jobs).toEqual(rows);
  rows = [{ ...rows[0], status: "running", pagesDone: 0 }];
  await tick(1200);
  expect(latest().jobs).toEqual(rows);
  const count = commits.mock.calls.length;
  await tick(1200);
  expect(commits).toHaveBeenCalledTimes(count);
  rows = [];
  await tick(1200);
  expect(latest().jobs).toEqual([]);
});

it("tracks independent book layout changes even when the main job is complete", async () => {
  rows = [
    {
      ...completed,
      bookLayout: { status: "running", pagesDone: 0, pagesTotal: 2 },
    },
  ];
  await mount();
  rows = [
    {
      ...rows[0],
      bookLayout: { status: "running", pagesDone: 1, pagesTotal: 2 },
    },
  ];
  await tick(1200);
  expect(latest().jobs).toEqual(rows);
  rows = [
    {
      ...rows[0],
      bookLayout: { status: "failed", pagesDone: 1, pagesTotal: 2 },
      warning: "failed",
    },
  ];
  await tick(1200);
  expect(latest().jobs).toEqual(rows);
  const count = fetchProcessing.mock.calls.length;
  await tick(1200);
  expect(fetchProcessing).toHaveBeenCalledTimes(count);
});

it("preserves the last jobs on failure and clears the error on an identical recovery", async () => {
  rows = [
    {
      ...completed,
      phase: "translating",
      status: "running",
      translating: { status: "running", detail: "" },
    },
  ];
  await mount();
  const snapshot = latest().jobs;
  fetchProcessing
    .mockRejectedValueOnce(new Error("offline"))
    .mockRejectedValueOnce(new Error("offline"));
  await tick(1200);
  expect(latest().error).toBe("offline");
  expect(latest().jobs).toBe(snapshot);
  const count = commits.mock.calls.length;
  await tick(1200);
  expect(commits).toHaveBeenCalledTimes(count);
  await tick(1200);
  expect(latest().error).toBe("");
  expect(latest().jobs).toBe(snapshot);
  rows = [
    {
      ...rows[0],
      translating: { status: "failed", detail: "translation failed" },
    },
  ];
  await tick(1200);
  expect(latest().jobs).toEqual(rows);
});

it("does not poll while hidden, including on mount, and refreshes immediately when shown", async () => {
  await visible(false);
  await mount();
  await tick(60_000);
  expect(fetchProcessing).not.toHaveBeenCalled();
  await visible(true);
  expect(fetchProcessing).toHaveBeenCalledTimes(1);
  await visible(false);
  await tick(60_000);
  expect(fetchProcessing).toHaveBeenCalledTimes(1);
  await visible(true);
  expect(fetchProcessing).toHaveBeenCalledTimes(2);
});

it("ignores a response from before hiding and does not start a second timer", async () => {
  let finish!: (response: Response) => void;
  fetchProcessing.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await mount();
  const signal = fetchProcessing.mock.calls[0][1]?.signal;
  await visible(false);
  expect(signal?.aborted).toBe(true);
  await visible(true);
  expect(latest().jobs).toEqual(rows);
  const count = commits.mock.calls.length;
  await act(async () =>
    finish(Response.json([{ ...completed, status: "failed" }])),
  );
  expect(commits).toHaveBeenCalledTimes(count);
  await tick(10_000);
  expect(fetchProcessing).toHaveBeenCalledTimes(3);
});

it("tracks local image progress independently of paused translation", async () => {
  rows = [
    {
      ...completed,
      status: "paused",
      enabled: false,
      converting: { status: "queued", detail: "" },
      conversionsTotal: 2,
    },
  ];
  await mount();
  rows = [
    {
      ...rows[0],
      converting: { status: "running", detail: "" },
      conversionsDone: 1,
    },
  ];
  await tick(1200);
  expect(latest().jobs).toEqual(rows);
  rows = [
    {
      ...rows[0],
      converting: { status: "complete", detail: "" },
      conversionsDone: 2,
    },
  ];
  await tick(1200);
  expect(latest().jobs).toEqual(rows);
});

it("keeps immutable window rounds through an independent lane and clears without replay", async () => {
  const center = useTaskCenter.getState;
  await mount();
  expect(center().history).toHaveLength(0);
  const vision = {
    runId: "one",
    startedAt: new Date().toISOString(),
    elapsedMs: 8000,
    currentRate: 1,
    averageRate: 2,
    peakRate: 3,
    totalFinalized: true,
    samples: [{ done: 1, rate: 2, elapsedMs: 8000 }],
  };
  rows = [
    {
      ...completed,
      converting: { status: "running", detail: "" },
      telemetry: { vision },
    },
  ];
  await act(async () => {
    await Promise.all([refreshProcessing(), refreshProcessing()]);
  });
  expect(fetchProcessing).toHaveBeenCalledTimes(2);
  expect(center().completed).toBe(false);
  rows = [{ ...rows[0], converting: { status: "complete", detail: "" } }];
  await tick(1200);
  expect(center().history[0].job.telemetry?.vision).toEqual(vision);
  expect(center().completed).toBe(true);
  await tick(3000);
  expect(center().completed).toBe(false);
  rows = [
    {
      ...rows[0],
      telemetry: { vision: { ...vision, runId: "two", elapsedMs: 250 } },
    },
  ];
  await tick(7000);
  expect(
    center().history.map((t) => t.job.telemetry?.vision?.elapsedMs),
  ).toEqual([250, 8000]);
  expect(center().completed).toBe(false);
  clearCompleted();
  await tick(10000);
  expect(center().history).toHaveLength(0);
});

it("rechecks eligibility under shared document locks with at most two in flight", async () => {
  rows = ["a", "b", "c", "d"].map((documentId) => ({
    ...completed,
    documentId,
    phase: "translating",
    status: "running",
  }));
  rows[0] = {
    ...rows[0],
    bookLayout: { status: "running", pagesDone: 30, pagesTotal: 300 },
  };
  rows[1] = { ...rows[1], converting: { status: "running", detail: "" } };
  await mount();
  const resolvers: ((job: Processing) => void)[] = [];
  const write = vi
    .spyOn(api, "controlProcessing")
    .mockImplementation(
      () => new Promise((resolve) => resolvers.push(resolve)),
    );
  const stages = ["layout", "vision", "translation", "translation"] as const;
  const targets = latest().jobs.map((job, index) => ({
    job,
    stage: stages[index],
  }));
  const result = runBatch(targets, "pause");
  expect(write).toHaveBeenCalledTimes(2);
  expect(await runTask(targets[0].job, "translation", "pause")).toBe("skipped");
  // The document is still pausable, but only on its recognition stage.
  rows[2] = {
    ...completed,
    documentId: "c",
    converting: { status: "running", detail: "" },
  };
  write.mockRejectedValueOnce(new Error("failed"));
  await act(async () => {
    resolvers[0](completed);
    resolvers[1](completed);
    expect(await result).toEqual({ success: 2, failed: 1, skipped: 1 });
  });
  expect(write.mock.calls).toEqual([
    ["a", "layout", "pause"],
    ["b", "vision", "pause"],
    ["d", "translation", "pause"],
  ]);
  expect(useTaskCenter.getState().locks.size).toBe(0);
});
