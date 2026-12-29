import type { Processing, ProcessingStageTelemetry } from "@neoread/core";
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
    unit: "块",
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
  telemetry?: ProcessingStageTelemetry;
  key: StageKey;
  status: Processing["status"] | "unused";
  stateLabel: string;
  partial: boolean;
  done: number;
  failed: number;
  remaining: number;
  total: number;
  value: number | null;
  detail?: string;
};

function stage(
  job: Processing,
  key: StageKey,
  status: Stage["status"],
  completed = 0,
  count = 0,
  detail?: string,
): Stage {
  const total = Number.isFinite(count) ? Math.max(0, count) : 0;
  const done = Number.isFinite(completed) ? Math.max(0, completed) : 0;
  const failed =
    key === "vision" && !job.reparsing
      ? Math.max(0, job.conversionsFailed ?? 0)
      : 0;
  // A completed recognition batch counts both successes and image fallbacks.
  if (status === "complete" && total > 0 && done === 0 && failed >= total) {
    status = "failed";
    detail = "所有块均未识别，已保留原图";
  }
  const partial = status === "complete" && failed > 0;
  let stateLabel = states[status];
  if (partial) stateLabel = "部分未识别";
  else if (key === "vision" && status === "failed") stateLabel = "识别失败";
  else if (key === "vision" && status === "waiting") stateLabel = "等待版面";
  else if (key === "translation" && status === "unused") stateLabel = "未翻译";
  return {
    telemetry: job.telemetry?.[key],
    key,
    status,
    done,
    failed,
    remaining: Math.max(0, total - done - failed),
    total,
    partial,
    value:
      total && status !== "queued" ? Math.min(100, (100 * done) / total) : null,
    stateLabel,
    detail: partial ? `${failed} 块未识别，已保留原图` : detail,
  };
}

// Mirrors claimProcessingSQL. This gate applies only to the main queue,
// never to book layout or recognition, which have independent workers.
function mainEnabled(job: Processing) {
  return job.enabled !== false || !!job.translationBlocks?.length;
}

function translationPaused(job: Processing) {
  return (
    job.status === "paused" ||
    (!mainEnabled(job) && job.phase === "translating")
  );
}

export function translationWait(job: Processing) {
  if (
    job.reparsing ||
    translationPaused(job) ||
    job.phase !== "translating" ||
    job.status === "failed"
  )
    return;
  if (job.status !== "waiting" && job.translating?.status !== "waiting") return;
  return job.waitReason === "ocr" ? "ocr" : "assistant";
}

function translationStatus(job: Processing): Stage["status"] {
  if (job.reparsing) return job.status === "paused" ? "paused" : "queued";
  if (job.phase === "learning") return "queued";
  if (translationPaused(job))
    return job.manualTranslation ? "unused" : "paused";
  if (job.status === "failed" || job.status === "waiting") return job.status;
  if (job.translating) return job.translating.status;
  if (job.phase === "ready")
    return job.translationsTotal ? "complete" : "unused";
  return job.status;
}

export type TaskCommand = "pause" | "resume" | "start" | "retry" | "settings";

function taskCommand(
  job: Processing,
  step: Stage,
  wait: ReturnType<typeof translationWait>,
): TaskCommand | undefined {
  if (step.key === "vision") {
    if (job.reparsing || !job.converting) return;
    if (step.status === "running" || step.status === "queued") return "pause";
    if (step.status === "paused") return "resume";
    return;
  }
  if (step.key === "translation" && wait)
    return wait === "assistant" ? "settings" : undefined;
  const scoped =
    job.translationScopeKind || job.translationBlocks?.length || job.chapter;
  if (scoped) return;
  if (
    step.status === "failed" &&
    job.enabled &&
    job.status === "failed" &&
    (step.key === "translation" || job.phase === "learning" || job.reparsing)
  )
    return "retry";
  if (
    step.key !== "translation" ||
    job.phase !== "translating" ||
    job.reparsing ||
    job.bookLayout
  )
    return;
  if (job.manualTranslation && step.status === "unused") return "start";
  if (step.status === "paused" && job.startedAt) return "resume";
  if (step.status === "running" && job.enabled) return "pause";
}

// Only published lanes participate. Placeholder stages behind layout must not
// keep a failed or paused job in the active count.
export function pipeline(job: Processing) {
  const learning = job.phase === "learning" || job.reparsing;
  const book = !learning && job.bookLayout;
  const layoutStatus = !learning
    ? "complete"
    : !mainEnabled(job) && job.status === "queued"
      ? "paused"
      : job.status === "waiting"
        ? "queued"
        : job.status;
  const layout = book
    ? stage(
        job,
        "layout",
        book.status,
        book.pagesDone,
        book.pagesTotal,
        book.status === "failed" ? "打开图书或重启应用后会重新识别" : undefined,
      )
    : stage(
        job,
        "layout",
        layoutStatus,
        job.pagesDone,
        job.pagesTotal,
        learning ? job.detail : job.warning,
      );
  const vision = job.reparsing
    ? stage(job, "vision", "waiting")
    : stage(
        job,
        "vision",
        job.converting && job.conversionsPaused
          ? "paused"
          : (job.converting?.status ?? (learning ? "queued" : "unused")),
        job.conversionsDone,
        job.conversionsTotal,
        job.converting?.detail,
      );
  // A translation blocked on OCR follows recognition and has no independent action.
  const wait = translationWait(job);
  const ocrPaused = wait === "ocr" && vision.status === "paused";
  const translation = stage(
    job,
    "translation",
    wait === "ocr" ? (ocrPaused ? "paused" : "queued") : translationStatus(job),
    job.reparsing ? 0 : job.translationsDone,
    job.reparsing ? 0 : job.translationsTotal,
    job.reparsing
      ? "等待版面"
      : job.translating?.detail ||
          (job.phase === "translating" ? job.detail : undefined),
  );
  if (wait === "ocr") {
    translation.stateLabel = ocrPaused ? "识别已暂停" : "等待本地文字识别";
    translation.detail = undefined;
  }
  const steps = [layout, vision, translation];
  const participating = steps.filter(
    (s) =>
      s.status !== "unused" &&
      (s === layout ||
        (s === vision ? job.converting && !job.reparsing : !learning)),
  );
  const commands: Partial<Record<StageKey, TaskCommand>> = {};
  for (const step of steps) {
    const command = taskCommand(job, step, wait);
    if (command) commands[step.key] = command;
  }
  const running = participating.some((s) => s.status === "running");
  const active = running || participating.some((s) => s.status === "queued");
  const failed = participating.some((s) => s.status === "failed");
  const needsAttention = failed || wait === "assistant";
  const paused =
    vision.status === "paused" ||
    (translation.status === "paused" &&
      (Boolean(job.startedAt) || job.reparsing === true));
  const pending = participating.some((s) => s.status === "waiting");
  const settled =
    !active &&
    !needsAttention &&
    !paused &&
    !pending &&
    layout.status === "complete";
  const tracked = active || needsAttention || paused || pending;
  const order = learning ? participating : [vision, layout, translation];
  const current =
    order.find(
      (s) =>
        s.status !== "complete" &&
        s.status !== "unused" &&
        s.status !== "paused",
    ) ??
    (vision.status === "paused" ? vision : paused ? translation : undefined);
  return {
    layout,
    vision,
    translation,
    steps,
    participating,
    current,
    tracked,
    commands,
    running,
    active,
    failed,
    needsAttention,
    paused,
    pending,
    settled,
  };
}

export function processingActive(job?: Processing) {
  return !!job && pipeline(job).active;
}

export function stageTone(s: Stage): Tone {
  return s.status === "failed"
    ? "critical"
    : s.partial
      ? "attention"
      : s.status === "complete"
        ? "positive"
        : stages[s.key].tone;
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

// Reproject the entire run against the latest batch total.
export function throughput({ total, value, telemetry }: Stage) {
  const scale = telemetry?.peakRate ? telemetry.peakRate * 1.15 : 1;
  const points =
    total && telemetry
      ? telemetry.samples.map(({ done, rate }) => ({
          x: (100 * done) / total,
          y: 100 - (100 * rate) / scale,
        }))
      : [];
  return { progress: value ?? 0, points };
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
