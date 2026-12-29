import { useEffect, useState } from "react";
import { Languages, RefreshCw, Settings2, Pause, Play } from "lucide-react";
import { useTaskCenter, useTelemetry, runTask } from "./processing-center";
import type { Processing } from "@neoread/core";
import { Button } from "@neoread/ui/components/button";
import { toast } from "sonner";
import { useReducedMotion } from "./motion";
import { tone } from "./tone";
import { MiniProgress } from "./ProcessingDetails";
import {
  formatRate,
  pipeline,
  stageTone,
  stages,
  throughput,
  type Stage,
  type TaskCommand,
} from "./processing-telemetry";

type MonitorProps = {
  job?: Processing;
  placement: "reader" | "row" | "cover";
};
function shortLabel(s: Stage, job: Processing, reader: boolean) {
  const name =
    s.key === "layout"
      ? job.bookLayout
        ? "识别"
        : "解析"
      : s.key === "vision"
        ? "识别"
        : "翻译";
  if (s.status === "failed") return name + "失败";
  if (s.status === "waiting") return s.stateLabel;
  if (s.status === "complete") return s.partial ? s.stateLabel : name + "完成";
  if (s.status === "paused")
    return s.key === "layout" ? "解析已暂停" : name + "已暂停";
  if (s.status === "queued" && s.key !== "layout") return s.stateLabel;
  if (s.key === "vision" && reader) return "本地识别公式与表格";
  return s.status === "queued" ? "等待" + name : name + "中";
}

const controlName = {
  layout: "版面解析",
  vision: "本地识别",
  translation: " AI 翻译",
};

export function TaskAction({
  job,
  stage,
  onSettings,
  command,
}: {
  job: Processing;
  stage: Stage;
  onSettings?: () => void;
  command: TaskCommand | undefined;
}) {
  const disabled = useTaskCenter(
    (s) => !!s.error || s.locks.has(job.documentId),
  );
  if (!command) return null;
  const Icon = {
    pause: Pause,
    resume: Play,
    start: Languages,
    settings: Settings2,
    retry: RefreshCw,
  }[command];
  const text = {
    pause: "暂停",
    resume: "继续",
    start: "翻译",
    settings: "设置",
    retry: "重试",
  }[command];
  const label = {
    pause: text + controlName[stage.key],
    resume: text + controlName[stage.key],
    start: text,
    settings: "前往 AI 设置",
    retry: stages[stage.key].retry,
  }[command];
  return (
    <Button
      size="xs"
      variant="secondary"
      aria-label={label}
      title={label}
      className="shrink-0 whitespace-nowrap disabled:pointer-events-auto"
      data-row-action
      disabled={command !== "settings" && disabled}
      onDoubleClick={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        if (command === "settings") onSettings?.();
        else
          void runTask(job, stage.key, command).catch((e) =>
            toast.error(e.message),
          );
      }}
    >
      <Icon className="size-3" />
      {text}
    </Button>
  );
}

export function ProcessingMonitor({ job, placement }: MonitorProps) {
  const flow = job && pipeline(job);
  const current = flow?.current?.key;
  const [last, setLast] = useState(current);
  const reduced =
    useReducedMotion() ||
    globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const reader = placement === "reader";
  const cover = placement === "cover";
  const leaving =
    !!last &&
    last !== current &&
    flow?.[last].status === "complete" &&
    !reduced &&
    (reader || cover);
  useEffect(() => {
    if (!leaving) {
      setLast(current);
      return;
    }
    const timer = setTimeout(() => setLast(current), reader ? 420 : 750);
    return () => clearTimeout(timer);
  }, [current, leaving, reader]);
  const key = leaving ? last : current;
  const stage = key && flow?.[key];
  if (!job || !flow) return null;
  const translate =
    !reader && !current && flow.commands.translation === "start" ? (
      <TaskAction
        job={job}
        stage={flow.translation}
        command={flow.commands.translation}
      />
    ) : null;
  const manual =
    cover && translate ? (
      <span
        className="cover-analyze"
        data-row-action
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        {translate}
      </span>
    ) : (
      translate
    );
  if (!stage)
    return (
      manual ??
      (cover && job.incomplete ? (
        <span className="cover-incomplete" title={job.warning || job.detail}>
          正文不完整
        </span>
      ) : null)
    );
  return (
    <div
      className={
        reader
          ? "recognition-progress"
          : cover
            ? "cover-processing"
            : "paper-title-processing"
      }
      {...tone(stageTone(stage))}
      data-leaving={leaving}
    >
      {manual}
      <MonitorContent
        job={job}
        stage={stage}
        reader={reader}
        leaving={leaving}
      />
    </div>
  );
}

function MonitorContent({
  job,
  stage,
  reader,
  leaving,
}: {
  job: Processing;
  stage: Stage;
  reader: boolean;
  leaving: boolean;
}) {
  const telemetry = useTelemetry((state) => state.get(job.documentId));
  const data = telemetry?.[stage.key] ?? stage.telemetry;
  const chart = throughput({ ...stage, telemetry: data });
  const label = shortLabel(stage, job, reader);
  const { key, done, total, value } = stage;
  const percent = value === null ? "—" : Math.floor(value) + "%";
  const rate =
    data?.currentRate === undefined
      ? undefined
      : formatRate(key, data.currentRate);
  return (
    <div
      className="monitor-summary"
      key={key}
      data-active={!leaving && stage.status === "running"}
    >
      <div className="monitor-line">
        <span className="monitor-label">{label}</span>
        {total > 0 && (
          <span className="monitor-count">
            {reader || job.bookLayout
              ? done + " / " + total
              : done + "/" + total}
            {job.bookLayout && key === "layout" ? " 页" : ""}
          </span>
        )}
        {rate && <span className="monitor-rate">{rate}</span>}
        <strong>{percent}</strong>
      </div>
      <MiniProgress label={label} stage={stage} chart={chart} />
    </div>
  );
}
