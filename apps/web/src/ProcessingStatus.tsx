import { processingTone, tone } from "./tone";
import { useEffect, useRef, useState } from "react";
import { Check, ImageIcon, ScanLine, RefreshCw, Languages } from "lucide-react";
import type { Processing } from "@neoread/core";
import { api } from "@neoread/api";
import { Progress } from "@neoread/ui/components/progress";
import { Button } from "@neoread/ui/components/button";
import { toast } from "sonner";

const activePollMs = 1200;
const idlePollMs = 10_000;

export function conversionActive(job: Processing) {
  return (
    job.converting?.status === "queued" || job.converting?.status === "running"
  );
}

function recognitionValue(job: Processing) {
  if (job.converting?.status === "queued" || !job.conversionsTotal) return null;
  return Math.min(
    100,
    (100 * (job.conversionsDone ?? 0)) / job.conversionsTotal,
  );
}

export function RecognitionProgress({ job }: { job: Processing }) {
  const active = conversionActive(job);
  const [visible, setVisible] = useState(active);
  useEffect(() => {
    if (active) {
      setVisible(true);
      return;
    }
    if (!visible) return;
    const timer = setTimeout(() => setVisible(false), 420);
    return () => clearTimeout(timer);
  }, [active, visible]);
  if (!visible && !active) return null;
  const value = recognitionValue(job);
  const label = value === null ? "本地引擎启动中…" : "本地识别公式与表格";
  return (
    <div
      {...tone("agent")}
      className="recognition-progress"
      data-leaving={!active}
      aria-hidden={!active}
    >
      <div className="flex items-center gap-3">
        <span className="truncate">{label}</span>
        {value !== null && (
          <>
            <span className="ml-auto text-muted-foreground">
              {job.conversionsDone ?? 0} / {job.conversionsTotal}
            </span>
            <span className="min-w-8 text-right">{Math.floor(value)}%</span>
          </>
        )}
      </div>
      <Progress
        aria-label={label}
        value={value}
        className="processing-progress"
      />
    </div>
  );
}

function isActive(job: Processing) {
  return (
    conversionActive(job) ||
    job.status === "queued" ||
    job.status === "running" ||
    job.bookLayout?.status === "queued" ||
    job.bookLayout?.status === "running"
  );
}

/** Polls processing while visible; `onPoll` runs after each successful read. */
export function useProcessing(onPoll?: () => void) {
  const [jobs, setJobs] = useState<Processing[]>([]);
  const [error, setError] = useState("");
  const snapshot = useRef("[]");
  const lastError = useRef("");
  const pollListener = useRef(onPoll);
  pollListener.current = onPoll;
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let controller: AbortController | undefined;
    let interval = idlePollMs;
    const reportError = (message: string) => {
      if (message === lastError.current) return;
      lastError.current = message;
      setError(message);
    };
    const poll = async (signal: AbortSignal) => {
      try {
        const next = await api.processing(signal);
        if (signal.aborted) return;
        // The server returns ordered JSON records, including independent book layout progress.
        const encoded = JSON.stringify(next);
        if (encoded !== snapshot.current) {
          snapshot.current = encoded;
          setJobs(next);
        }
        interval = next.some(isActive) ? activePollMs : idlePollMs;
        reportError("");
        pollListener.current?.();
      } catch (e) {
        if (signal.aborted) return;
        reportError((e as Error).message);
      }
      timer = setTimeout(() => void poll(signal), interval);
    };
    const stop = () => {
      controller?.abort();
      controller = undefined;
      clearTimeout(timer);
    };
    const syncVisibility = () => {
      if (document.visibilityState === "hidden") stop();
      else if (!controller) {
        controller = new AbortController();
        void poll(controller.signal);
      }
    };
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () => {
      document.removeEventListener("visibilitychange", syncVisibility);
      stop();
    };
  }, []);
  return { jobs, error };
}
export function processingStages(job: Processing) {
  const learned = job.phase !== "learning";
  const translated = job.translating
    ? job.translating.status === "complete"
    : job.phase === "ready";
  return [
    {
      key: "learning",
      label: learned ? (job.incomplete ? "已处理部分" : "处理完成") : "处理中",
      icon: ScanLine,
      done: learned,
      active: !learned && job.status === "running",
      value: learned
        ? 100
        : job.pagesTotal
          ? Math.min(100, (job.pagesDone / job.pagesTotal) * 100)
          : null,
      count: job.pagesTotal
        ? `${job.pagesDone} / ${job.pagesTotal} 页`
        : "正在识别正文",
    },
    {
      key: "translating",
      label: translated ? "翻译完成" : "翻译中",
      icon: Languages,
      done: translated,
      active: job.translating
        ? job.translating.status === "running"
        : job.phase === "translating" && job.status === "running",
      value: translated
        ? 100
        : job.translationsTotal
          ? Math.min(100, (job.translationsDone / job.translationsTotal) * 100)
          : 0,
      count: learned
        ? `${job.translationsDone} / ${job.translationsTotal} 段`
        : "等待处理完成",
    },
    // Image conversions run in their own queue and report separately.
    ...(job.conversionsTotal
      ? [
          {
            key: "converting",
            label:
              job.converting?.status === "complete"
                ? "识别完成"
                : job.converting?.status === "queued"
                  ? "本地引擎启动中…"
                  : "本地识别中",
            icon: ImageIcon,
            done: job.converting?.status === "complete",
            active: conversionActive(job),
            value: recognitionValue(job),
            count: `${job.conversionsDone ?? 0} / ${job.conversionsTotal ?? 0}`,
          },
        ]
      : []),
  ];
}
function coverPhase(job: Processing) {
  if (job.phase === "learning" && job.status !== "paused") return "learning";
  if (conversionActive(job)) return "converting";
  return job.phase === "ready" || job.status === "paused"
    ? "ready"
    : "translating";
}
function stageLabel(
  label: string,
  status: Processing["status"],
  learningName: string,
) {
  const name = label.startsWith("翻译") ? "翻译" : learningName;
  if (status === "queued") return `等待${name}`;
  if (status === "waiting") return `${name}待配置`;
  if (status === "failed") return name === "翻译" ? "翻译中断" : `${name}失败`;
  return label;
}
export function CoverProcessing({
  job,
  onSettings,
  unavailable = false,
  learningName = "处理",
}: {
  job: Processing;
  onSettings: () => void;
  unavailable?: boolean;
  learningName?: "处理" | "学习" | "解析";
}) {
  const nextPhase = coverPhase(job);
  const [previous, setPhase] = useState(nextPhase);
  const phase = previous === "ready" ? nextPhase : previous;
  const [retrying, setRetrying] = useState(false);
  const retryLock = useRef(false);
  useEffect(() => {
    retryLock.current = false;
    setRetrying(false);
  }, [job.updatedAt]);
  const leaving = phase !== nextPhase;
  useEffect(() => {
    if (previous === "ready") {
      setPhase(nextPhase);
      return;
    }
    if (!leaving) return;
    const timer = setTimeout(() => setPhase(nextPhase), 750);
    return () => clearTimeout(timer);
  }, [leaving, nextPhase, previous]);
  if (phase === "ready")
    return job.bookLayout ? (
      <CoverBookLayout layout={job.bookLayout} />
    ) : job.incomplete ? (
      <span className="cover-incomplete" title={job.warning || job.detail}>
        正文不完整
      </span>
    ) : null;
  const stages = processingStages(job).filter((stage) => stage.key === phase);
  const status = (key: string, done: boolean): Processing["status"] => {
    if (done) return "complete";
    if (key === "converting") return "running";
    if (key === "translating" && job.translating) return job.translating.status;
    return key === job.phase ? job.status : "queued";
  };
  const retry = async () => {
    if (retryLock.current) return;
    retryLock.current = true;
    setRetrying(true);
    try {
      await api.process(job.documentId);
    } catch (e) {
      retryLock.current = false;
      setRetrying(false);
      toast.error((e as Error).message);
    }
  };
  return (
    <div
      className="cover-processing"
      key={phase}
      data-compact={phase !== "learning"}
      data-leaving={leaving}
      title={
        unavailable
          ? "暂时无法同步进度"
          : [
              job.detail,
              job.warning,
              job.translating?.detail,
              job.translating?.warning,
              job.converting?.detail,
            ]
              .filter(Boolean)
              .join("\n")
      }
    >
      {stages.map((stage) => {
        const state = status(stage.key, stage.done);
        const label = stageLabel(
          stage.label.replace("处理", learningName),
          state,
          learningName,
        );
        const count =
          stage.key === "learning"
            ? stage.value === null
              ? ""
              : `${Math.floor(stage.value)}%`
            : stage.key === "converting"
              ? `${job.conversionsDone ?? 0}/${job.conversionsTotal ?? 0}`
              : `${job.translationsDone}/${job.translationsTotal}`;
        return (
          <div
            key={stage.key}
            className="processing-step"
            data-stage={stage.key}
            data-active={!unavailable && !leaving && stage.active}
            {...tone(unavailable ? undefined : processingTone(state))}
            title={
              stage.key === "converting"
                ? job.converting?.detail
                : stage.key === "translating"
                  ? job.translating?.detail
                  : job.detail
            }
          >
            <div className="processing-step-heading" role="status">
              {stage.done && (
                <Check className="size-3 processing-complete-icon" />
              )}
              {phase !== "learning" && stage.active && !stage.done && (
                <span
                  className="processing-activity-dot"
                  data-active={!unavailable && !leaving}
                  aria-hidden="true"
                />
              )}
              {phase !== "learning" &&
              !leaving &&
              (state === "waiting" || state === "failed") ? (
                <Button
                  size="xs"
                  variant="ghost"
                  className="cover-processing-action"
                  aria-label={
                    state === "waiting" ? "需要先设置 AI" : "重试翻译"
                  }
                  disabled={state === "failed" && (retrying || unavailable)}
                  onClick={state === "waiting" ? onSettings : retry}
                >
                  {state === "failed" && <RefreshCw className="size-3" />}
                  <span className="processing-label">{label}</span>
                </Button>
              ) : (
                <span className="processing-label">{label}</span>
              )}
              <span className="processing-count">
                <span
                  className="processing-count-value"
                  key={`${unavailable}:${count}`}
                >
                  {unavailable ? "离线" : count}
                </span>
              </span>
              {phase === "learning" && !leaving && state === "failed" && (
                <Button
                  size="icon-xs"
                  variant="ghost"
                  className="cover-processing-action cover-processing-retry"
                  aria-label={`重试${learningName}`}
                  disabled={retrying || unavailable}
                  onClick={retry}
                >
                  <RefreshCw className="size-3" />
                </Button>
              )}
            </div>
            {(phase === "learning" || phase === "converting") && (
              <Progress
                aria-label={label}
                value={stage.value ?? (stage.active && !unavailable ? null : 0)}
                className="processing-progress"
              />
            )}
            {phase === "learning" && !leaving && state === "waiting" && (
              <Button
                size="xs"
                variant="ghost"
                className="cover-processing-action"
                onClick={onSettings}
              >
                需要先设置 AI
              </Button>
            )}
          </div>
        );
      })}
    </div>
  );
}
const bookLayoutLabels = {
  queued: "等待识别",
  running: "识别中",
  failed: "识别失败",
  complete: "识别完成",
};
// Book PDFs parse their layout in the background; fade out once every page is parsed.
function CoverBookLayout({
  layout,
}: {
  layout: NonNullable<Processing["bookLayout"]>;
}) {
  const active = layout.status !== "complete";
  const [visible, setVisible] = useState(active);
  useEffect(() => {
    if (active) {
      setVisible(true);
      return;
    }
    const timer = setTimeout(() => setVisible(false), 750);
    return () => clearTimeout(timer);
  }, [active]);
  if (!visible) return null;
  const label = bookLayoutLabels[layout.status];
  const value = layout.pagesTotal
    ? Math.min(100, (layout.pagesDone / layout.pagesTotal) * 100)
    : null;
  return (
    <div
      className="cover-processing"
      data-compact={false}
      data-leaving={!active}
      title={
        layout.status === "failed"
          ? "打开图书或重启应用后会重新识别"
          : undefined
      }
    >
      <div
        className="processing-step"
        data-active={layout.status === "running"}
        {...tone(processingTone(layout.status))}
      >
        <div className="processing-step-heading" role="status">
          {!active && <Check className="size-3 processing-complete-icon" />}
          <span className="processing-label">{label}</span>
          {layout.pagesTotal > 0 && (
            <span className="processing-count">
              <span className="processing-count-value" key={layout.pagesDone}>
                {layout.pagesDone} / {layout.pagesTotal} 页
              </span>
            </span>
          )}
        </div>
        <Progress
          aria-label={label}
          value={value ?? (layout.status === "running" ? null : 0)}
          className="processing-progress"
        />
      </div>
    </div>
  );
}
