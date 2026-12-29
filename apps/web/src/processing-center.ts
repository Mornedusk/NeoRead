import { useEffect, useLayoutEffect, useMemo } from "react";
import { create } from "zustand";
import { api } from "@neoread/api";
import type { Document, Processing, ProcessingTelemetry } from "@neoread/core";
import {
  pipeline,
  type StageKey,
  type TaskCommand,
} from "./processing-telemetry";

export type BatchTarget = {
  job: Processing;
  stage: StageKey;
};
export type TaskRound = BatchTarget & { id: string };
type Center = {
  jobs: Processing[];
  live: TaskRound[];
  history: TaskRound[];
  error: string;
  updated?: number;
  completed: boolean;
  open: boolean;
  expanded: Record<string, StageKey | "current">;
  trigger?: HTMLElement;
  locks: ReadonlySet<string>;
  batch?: BatchCommand;
};

const initial: Center = {
  jobs: [],
  live: [],
  history: [],
  error: "",
  completed: false,
  open: false,
  expanded: {},
  locks: new Set(),
};
export const useTaskCenter = create<Center>(() => initial);
export const useTelemetry = create<ReadonlyMap<string, ProcessingTelemetry>>(
  () => new Map(),
);
const { getState: state, setState: update } = useTaskCenter;

export function openTaskCenter(trigger?: HTMLElement) {
  if (state().open) return;
  update({ open: true, trigger });
  void refreshProcessing();
}
export function expandTask(id: string, stage?: StageKey | "current") {
  const expanded = { ...state().expanded };
  if (stage) expanded[id] = stage;
  else delete expanded[id];
  update({ expanded });
}
export function clearCompleted() {
  const { history, expanded: previous } = state();
  const expanded = { ...previous };
  for (const { id } of history) delete expanded[id];
  update({ history: [], expanded, completed: false });
}

// Keep the baseline outside the clearable history. A timestamp or a new run
// distinguishes work that began and finished between two successful reads.
function newRun(
  job: Processing,
  before: Processing | undefined,
  since: number,
  flow: ReturnType<typeof pipeline>,
) {
  return (
    flow.participating.find(({ telemetry, key }) => {
      const old = before?.telemetry?.[key];
      return (
        telemetry &&
        (old
          ? old.runId !== telemetry.runId
          : Date.parse(telemetry.startedAt) >= since)
      );
    })?.key ??
    (job.completedAt &&
    job.completedAt !== before?.completedAt &&
    Date.parse(job.completedAt) >= since
      ? job.translationsTotal
        ? "translation"
        : "layout"
      : undefined)
  );
}

export type ProcessingClient = Pick<
  typeof api,
  "processing" | "setAssistance" | "process" | "localEngine"
>;
function createSession(client: ProcessingClient) {
  let sequence = 0;
  let baseline: Map<string, Processing> | undefined;
  let encoded = "[]";
  let flash: ReturnType<typeof setTimeout>;
  let library: Set<string> | undefined;
  let snapshot: Processing[] | undefined;
  let timer: ReturnType<typeof setTimeout>;
  let controller: AbortController | undefined;
  let interval = 10000;
  let requested = false;
  const waiting = new Set<() => void>();
  function release() {
    for (const done of waiting) done();
    waiting.clear();
  }
  let closed = false;

  function publishSnapshot(rows: Processing[], fresh = true) {
    snapshot = rows;
    const previous = state();
    const measurements = useTelemetry.getState();
    const next = new Map<string, ProcessingTelemetry>();
    const rounds = new Map(previous.live.map((t) => [t.job.documentId, t]));
    const live: TaskRound[] = [];
    const finished: TaskRound[] = [];
    const seen = new Map<string, Processing>();
    const jobs: Processing[] = [];
    let active = false;
    let finishedWithFallbacks = false;
    for (const raw of rows) {
      const { telemetry, ...job } = raw;
      const id = job.documentId;
      if (library && !library.has(id)) continue;
      jobs.push(job);
      const flow = pipeline(raw);
      const prior = rounds.get(id);
      const before = baseline?.get(id);
      active ||= flow.active;
      // JSON snapshots are immutable. Retain the last measurement of a
      // participating lane if the server evicts it before its siblings finish.
      const data: ProcessingTelemetry = { ...telemetry };
      for (const step of flow.participating) {
        const key = step.key;
        if (
          prior &&
          !data[key] &&
          step.status === "complete" &&
          before?.telemetry?.[key]
        )
          data[key] = before.telemetry[key];
      }
      const measured = Object.keys(data).length
        ? { ...job, telemetry: data }
        : job;
      seen.set(id, measured);
      if ("telemetry" in measured) {
        const old = measurements.get(id);
        next.set(
          id,
          old && JSON.stringify(old) === JSON.stringify(data) ? old : data,
        );
      }
      if (flow.tracked) {
        live.push({
          id: prior?.id ?? String(++sequence),
          job,
          stage: flow.current?.key ?? "layout",
        });
      } else if (flow.settled && baseline) {
        const stage =
          prior?.stage ?? newRun(raw, before, previous.updated!, flow);
        if (stage) {
          finishedWithFallbacks ||= flow.vision.partial;
          finished.push({
            id: prior?.id ?? String(++sequence),
            job: structuredClone(measured),
            stage,
          });
        }
      }
    }
    baseline = seen;
    live.sort((a, b) => Number(a.id) - Number(b.id));
    const history = previous.history.filter(
      (t) => !library || library.has(t.job.documentId),
    );
    const finishedIds = new Set(finished.map((t) => t.id));
    const canFlash = !live.length && !finishedWithFallbacks;
    const allFinished =
      fresh &&
      canFlash &&
      previous.live.some((t) => pipeline(t.job).active) &&
      previous.live.every((t) => finishedIds.has(t.id)) &&
      !previous.error;
    if (allFinished) {
      clearTimeout(flash);
      flash = setTimeout(() => update({ completed: false }), 3000);
    }
    useTelemetry.setState(next, true);
    const json = JSON.stringify(jobs);
    const changed = json !== encoded;
    encoded = json;
    update({
      jobs: changed ? jobs : previous.jobs,
      live: changed || finished.length ? live : previous.live,
      history:
        finished.length || history.length !== previous.history.length
          ? [...finished, ...history]
          : previous.history,
      completed: canFlash && (allFinished || previous.completed),
      error: fresh ? "" : previous.error,
      updated: fresh ? Date.now() : previous.updated,
    });
    interval = active ? 1200 : 10000;
  }

  function stop() {
    controller?.abort();
    controller = undefined;
    clearTimeout(timer);
  }
  async function poll() {
    requested = false;
    if (closed || document.visibilityState === "hidden") return release();
    controller = new AbortController();
    const { signal } = controller;
    try {
      const rows = await client.processing(signal);
      if (!signal.aborted) publishSnapshot(rows);
    } catch (e) {
      if (!signal.aborted)
        update({ error: (e as Error).message, completed: false });
    }
    if (!signal.aborted) {
      release();
      timer = setTimeout(poll, interval);
    }
  }
  function refresh(): Promise<void> {
    // Collapse synchronous invalidations. A pre-write response must never win.
    if (closed || document.visibilityState === "hidden")
      return Promise.resolve();
    stop();
    if (!requested) {
      requested = true;
      void Promise.resolve().then(poll);
    }
    return new Promise((resolve) => waiting.add(resolve));
  }
  function visibility() {
    if (document.visibilityState === "hidden") {
      stop();
      release();
    } else if (!controller) void refresh();
  }
  return {
    client,
    refresh,
    setLibrary(documents?: Document[]) {
      library = documents && new Set(documents.map((doc) => doc.id));
      if (snapshot) {
        const previousInterval = interval;
        publishSnapshot(snapshot, false);
        if (interval < previousInterval) void refresh();
      }
    },
    mount() {
      closed = false;
      visibility();
      document.addEventListener("visibilitychange", visibility);
      return () => {
        closed = true;
        document.removeEventListener("visibilitychange", visibility);
        stop();
        release();
        clearTimeout(flash);
        useTelemetry.setState(new Map(), true);
        update(initial, true);
      };
    },
  };
}
let session: ReturnType<typeof createSession> | undefined;
export function refreshProcessing() {
  return session?.refresh();
}

export function processingClient() {
  return session?.client ?? api;
}

export function useProcessing(
  documents?: Document[],
  client: ProcessingClient = api,
) {
  const current = useMemo(() => createSession(client), [client]);
  useLayoutEffect(() => current.setLibrary(documents), [current, documents]);
  useEffect(() => {
    session = current;
    const dispose = current.mount();
    return () => {
      session = undefined;
      dispose();
    };
  }, [current]);
  const jobs = useTaskCenter((s) => s.jobs);
  const error = useTaskCenter((s) => s.error);
  return { jobs, error };
}

export type BatchCommand = "pause" | "resume" | "retry";
type Write = Exclude<TaskCommand, "settings">;
export async function runTask(
  job: Processing,
  stage: StageKey,
  command: Write,
) {
  const id = job.documentId;
  const current = state();
  const latest = session ? current.jobs.find((j) => j.documentId === id) : job;
  if (
    current.error ||
    current.locks.has(id) ||
    !latest ||
    pipeline(latest).commands[stage] !== command
  )
    return "skipped";
  const client = processingClient();
  await writeProcessing(id, () => {
    if (command === "retry") return client.process(id);
    if (stage === "vision")
      return client.setAssistance(
        id,
        command === "pause" ? "pause_conversion" : "resume_conversion",
      );
    return client.setAssistance(id, command);
  });
  return "success";
}

export async function writeProcessing<T>(id: string, write: () => Promise<T>) {
  const owner = session;
  if (state().locks.has(id)) throw new Error("正在更新此文档的处理任务");
  update({ locks: new Set(state().locks).add(id) });
  try {
    return await write();
  } finally {
    await owner?.refresh();
    if (owner === session) {
      const locks = new Set(state().locks);
      locks.delete(id);
      update({ locks });
    }
  }
}
export async function runBatch(targets: BatchTarget[], command: BatchCommand) {
  const result = { success: 0, skipped: 0, failed: 0 };
  if (state().batch) return { ...result, skipped: targets.length };
  update({ batch: command });
  const owner = session;
  // Assign each document to one worker so sibling stages share the write lock in order.
  const documents = new Map<string, BatchTarget[]>();
  for (const target of targets) {
    const id = target.job.documentId;
    const group = documents.get(id);
    if (group) group.push(target);
    else documents.set(id, [target]);
  }
  const queue = documents.values();
  async function worker() {
    for (const group of queue) {
      for (const { job, stage } of group) {
        if (owner !== session) {
          result.skipped++;
          continue;
        }
        try {
          result[await runTask(job, stage, command)]++;
        } catch {
          result.failed++;
        }
      }
    }
  }
  try {
    await Promise.all([worker(), worker()]);
    return result;
  } finally {
    if (owner === session) update({ batch: undefined });
  }
}
