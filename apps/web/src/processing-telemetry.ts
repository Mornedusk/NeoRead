import type { Processing } from "@neoread/core";
import type { Tone } from "./tone";

export const stages = {
  layout: {
    label: "版面解析",
    short: "版面",
    retry: "重试解析",
    unit: "页",
    tone: "reading",
  },
  vision: {
    label: "公式与表格",
    short: "公式",
    retry: "重试识别",
    unit: "块",
    tone: "agent",
  },
  translation: {
    label: "AI 翻译",
    short: "翻译",
    retry: "重试翻译",
    unit: "段",
    tone: "attention",
  },
} as const;
export type StageKey = keyof typeof stages;
const states = {
  queued: "排队中",
  running: "处理中",
  complete: "已完成",
  waiting: "待配置",
  paused: "已暂停",
  failed: "失败",
  unused: "无需处理",
};
export type Stage = {
  key: StageKey;
  status: Processing["status"] | "unused";
  stateLabel: string;
  startup?: string;
  done: number;
  total: number;
  value: number | null;
  detail?: string;
};

function stage(
  key: StageKey,
  status: Stage["status"],
  completed = 0,
  count = 0,
  detail?: string,
): Stage {
  const total = Number.isFinite(count) ? Math.max(0, count) : 0;
  const done = Number.isFinite(completed) ? Math.max(0, completed) : 0;
  const startup =
    key === "vision" && status === "queued" ? "本地引擎启动中…" : undefined;
  const value = !total || startup ? null : Math.min(100, (100 * done) / total);
  return {
    key,
    status,
    done,
    total,
    value,
    startup,
    stateLabel: startup ? "启动中" : states[status],
    detail: startup ?? detail,
  };
}

function translationStatus(job: Processing): Stage["status"] {
  if (
    job.status === "paused" ||
    (job.enabled === false && job.phase === "translating")
  )
    return "paused";
  if (job.translating) return job.translating.status;
  if (job.phase === "learning") return "queued";
  if (job.phase === "ready")
    return job.translationsTotal ? "complete" : "unused";
  return job.status;
}

// Recognition has its own queue. It can run alongside translation or while
// translation is off. Book layout can also outlive the main job.
export function pipeline(job: Processing) {
  const learning = job.phase === "learning";
  const book = job.bookLayout;
  const layout =
    book && !learning
      ? stage(
          "layout",
          book.status,
          book.pagesDone,
          book.pagesTotal,
          book.status === "failed"
            ? "打开图书或重启应用后会重新识别"
            : undefined,
        )
      : stage(
          "layout",
          learning ? job.status : "complete",
          job.pagesDone,
          job.pagesTotal,
          learning ? job.detail : job.warning,
        );
  const vision = stage(
    "vision",
    job.converting?.status ?? (learning ? "queued" : "unused"),
    job.conversionsDone,
    job.conversionsTotal,
    job.converting?.detail,
  );
  const translation = stage(
    "translation",
    translationStatus(job),
    job.translationsDone,
    job.translationsTotal,
    job.translating?.detail ||
      (job.phase === "translating" ? job.detail : undefined),
  );
  const active = (s: Stage) =>
    s.status !== "complete" && s.status !== "unused" && s.status !== "paused";
  const resumable =
    job.phase === "translating" &&
    translation.status === "paused" &&
    job.startedAt &&
    !job.manualTranslation &&
    !job.bookLayout;
  let current: Stage | undefined;
  if (learning && active(layout)) current = layout;
  else if (job.converting && active(vision)) current = vision;
  else if (active(layout)) current = layout;
  else if (!learning && (active(translation) || resumable))
    current = translation;
  return { layout, vision, translation, current };
}

export function stageTone(s: Stage): Tone {
  return s.status === "failed"
    ? "critical"
    : s.status === "complete"
      ? "positive"
      : stages[s.key].tone;
}

type Sample = { time: number; done: number; rate?: number };
export type Telemetry = {
  key: StageKey;
  revision: string;
  status: "queued" | "running" | "complete";
  scope?: string;
  samples: Sample[];
  current?: number;
  average?: number;
  peak?: number;
  elapsed: number;
  eta?: number;
};
type History = ReadonlyMap<string, Telemetry>;
const windowMs = 6000;
const maxSamples = 30;

function measure(s: Stage, time: number, previous: Telemetry): Telemetry {
  const point: Sample = { time, done: s.done };
  const last = previous.samples.at(-1)!;
  // Count unchanged polls too. A stalled task falls to zero after one window.
  const samples = [...previous.samples, point];
  // Retain the stage origin and the recent speed window. Thin older samples
  // at the closest progress positions instead of stretching a sliding tail
  // back across the entire document.
  if (samples.length > maxSamples) {
    let remove = 1;
    for (let i = 2; i < samples.length - 10; i++) {
      if (
        samples[i + 1].done - samples[i - 1].done <
        samples[remove + 1].done - samples[remove - 1].done
      )
        remove = i;
    }
    samples.splice(remove, 1);
  }
  const from = previous.samples.find((p) => time - p.time <= windowMs) ?? last;
  const current = (1000 * (s.done - from.done)) / (time - from.time);
  point.rate = current;
  const elapsed = (time - samples[0].time) / 1000;
  const average = (s.done - samples[0].done) / elapsed;
  const eta =
    s.total > s.done && current > 0 ? (s.total - s.done) / current : undefined;
  return {
    ...previous,
    samples,
    current,
    average,
    peak: Math.max(previous.peak ?? 0, current),
    elapsed,
    eta,
  };
}

function sampleStage(
  job: Processing,
  stage: Stage,
  time: number,
  history?: Telemetry,
): Telemetry | undefined {
  const { key, status, done } = stage;
  if (status !== "queued" && status !== "running" && status !== "complete")
    return;
  const revision = JSON.stringify([
    job.layoutRevision,
    job.startedAt,
    key === "layout" && !!job.bookLayout,
  ]);
  const previous =
    history?.key === key && history.revision === revision ? history : undefined;
  // Scope and retranslation flags are cleared on success. Only compare them
  // between live translation samples, never against the terminal snapshot.
  const scope =
    key === "translation"
      ? JSON.stringify([job.retranslating, job.translationScopeKind])
      : undefined;
  const last = previous?.samples.at(-1);
  if (status === "complete" && previous?.status === "complete")
    return last?.done === done ? previous : undefined;
  const continuous =
    previous &&
    last &&
    done >= last.done &&
    time > last.time &&
    time - last.time <= windowMs * 2;
  // Queued samples measure time spent waiting, not running throughput.
  // Preserve their origin if the task finishes before we ever see it run.
  if (continuous && previous.status === "queued" && status !== "running") {
    const first = previous.samples[0];
    return {
      ...previous,
      status,
      elapsed: (time - first.time) / 1000,
      samples: [first, { time, done }],
    };
  }
  if (status === "complete") {
    if (!continuous) return;
    return {
      ...measure(stage, time, previous),
      status,
      current: undefined,
      eta: undefined,
    };
  }
  if (
    continuous &&
    previous.status === "running" &&
    status === "running" &&
    previous.scope === scope
  )
    return measure(stage, time, previous);
  return {
    key,
    revision,
    scope,
    status,
    samples: [{ time, done }],
    elapsed: 0,
  };
}

// Keep one observed stage per document. A completed stage gets exactly one
// final sample, even if an open monitor lives through many idle polls.
export function sampleProcessing(
  history: History,
  jobs: Processing[],
  time: number,
): History {
  const next = new Map<string, Telemetry>();
  for (const job of jobs) {
    const previous = history.get(job.documentId);
    const flow = pipeline(job);
    const stage = flow.current ?? (previous && flow[previous.key]);
    if (!stage) continue;
    const data = sampleStage(job, stage, time, previous);
    if (data) next.set(job.documentId, data);
  }
  return next;
}

export function formatTime(seconds?: number) {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0)
    return "计算中…";
  const total = Math.ceil(seconds);
  const minutes = Math.floor(total / 60);
  if (minutes >= 60)
    return [
      Math.floor(minutes / 60) + " 小时",
      minutes % 60 ? (minutes % 60) + " 分" : "",
    ]
      .join(" ")
      .trim();
  if (minutes > 0)
    return [minutes + " 分", total % 60 ? (total % 60) + " 秒" : ""]
      .join(" ")
      .trim();
  return total + " 秒";
}
export function formatRate(key: StageKey, value?: number) {
  if (value === undefined || !Number.isFinite(value) || value < 0)
    return "计算中…";
  const speed =
    value > 0 && value < 0.01
      ? "<0.01"
      : value.toFixed(value > 0 && value < 0.1 ? 2 : 1);
  return speed + " " + stages[key].unit + "/秒";
}

// The horizontal axis is work completed, never wall time. Leave unobserved
// work blank if the app first saw this stage part-way through.
export function throughput(stage: Stage, data?: Telemetry) {
  const scale = data?.peak ? data.peak * 1.15 : 1;
  const progress = stage.value ?? 0;
  const samples = data?.samples ?? [];
  const firstRate = samples[1]?.rate;
  const points =
    progress && firstRate !== undefined
      ? samples.map((p) => ({
          x: Math.min(progress, (100 * p.done) / stage.total),
          y: 100 - (100 * (p.rate ?? firstRate)) / scale,
        }))
      : [];
  return { progress, points };
}

export function elapsedClock(seconds: number) {
  const n = Math.floor(seconds);
  return [
    ...(n >= 3600 ? [Math.floor(n / 3600)] : []),
    Math.floor(n / 60) % 60,
    n % 60,
  ]
    .map((v) => String(v).padStart(2, "0"))
    .join(":");
}
