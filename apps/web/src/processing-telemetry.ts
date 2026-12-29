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
  startup?: string;
  done: number;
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
  const startup =
    key === "vision" && status === "queued" ? "本地引擎启动中…" : undefined;
  const value = !total || startup ? null : Math.min(100, (100 * done) / total);
  const awaitingOCR = key === "translation" && translationWait(job) === "ocr";
  return {
    telemetry: job.telemetry?.[key],
    key,
    // Translation remains queued behind local OCR. Only assistant waits
    // offer the monitor's settings action.
    status: awaitingOCR ? "queued" : status,
    done,
    total,
    value,
    startup,
    stateLabel: awaitingOCR
      ? "等待本地文字识别"
      : startup
        ? "启动中"
        : key === "vision" && status === "waiting"
          ? "等待版面"
          : states[status],
    detail: startup ?? detail,
  };
}

export function translationWait(job: Processing) {
  if (job.reparsing || job.status === "paused") return;
  if (job.status !== "waiting" && job.translating?.status !== "waiting") return;
  return job.waitReason === "ocr" ? "ocr" : "assistant";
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
  const learning = job.phase === "learning" || job.reparsing;
  const book = job.bookLayout;
  const layout =
    book && !learning
      ? stage(
          job,
          "layout",
          book.status,
          book.pagesDone,
          book.pagesTotal,
          book.status === "failed"
            ? "打开图书或重启应用后会重新识别"
            : undefined,
        )
      : stage(
          job,
          "layout",
          learning ? job.status : "complete",
          job.pagesDone,
          job.pagesTotal,
          learning ? job.detail : job.warning,
        );
  if (job.reparsing) {
    const paused = job.status === "paused";
    const translation = stage(
      job,
      "translation",
      paused ? "paused" : "queued",
      0,
      0,
      "等待版面",
    );
    return {
      layout,
      vision: stage(job, "vision", "waiting"),
      translation,
      current: paused ? translation : layout,
    };
  }
  const vision = stage(
    job,
    "vision",
    job.converting?.status ?? (learning ? "queued" : "unused"),
    job.conversionsDone,
    job.conversionsTotal,
    job.converting?.detail,
  );
  const translation = stage(
    job,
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
