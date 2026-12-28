import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import {
  ChevronDown,
  Languages,
  RefreshCw,
  Settings2,
  Pause,
  Play,
} from "lucide-react";
import type { Processing } from "@neoread/core";
import { api } from "@neoread/api";
import { Button } from "@neoread/ui/components/button";
import {
  Popover,
  PopoverTrigger,
  PopoverContent,
} from "@neoread/ui/components/popover";
import { toast } from "sonner";
import { useReducedMotion } from "./motion";
import { tone } from "./tone";
import { ProcessingDetails, MiniProgress } from "./ProcessingDetails";
import {
  formatRate,
  pipeline,
  sampleProcessing,
  stageTone,
  stages,
  throughput,
  type Stage,
  type Telemetry,
} from "./processing-telemetry";

const activePollMs = 1200;
const idlePollMs = 10_000;
// Subscribe per document, independent of the library-wide snapshot deduplication.
const useHistory = create<ReadonlyMap<string, Telemetry>>(() => new Map());
function interruptSampling() {
  useHistory.setState(
    (history) =>
      new Map([...history].filter(([, data]) => data.status === "complete")),
    true,
  );
}
function isActive(job: Processing) {
  return (
    job.converting?.status === "queued" ||
    job.converting?.status === "running" ||
    job.translating?.status === "running" ||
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
        useHistory.setState(
          (previous) => sampleProcessing(previous, next, performance.now()),
          true,
        );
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
        interruptSampling();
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
      if (document.visibilityState === "hidden") {
        stop();
        interruptSampling();
      } else if (!controller) {
        controller = new AbortController();
        void poll(controller.signal);
      }
    };
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () => {
      document.removeEventListener("visibilitychange", syncVisibility);
      stop();
      useHistory.setState(new Map(), true);
    };
  }, []);
  return { jobs, error };
}

type MonitorProps = {
  job?: Processing;
  placement: "reader" | "row" | "cover";
  title: string;
  onSettings: () => void;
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
  if (s.status === "waiting") return "待配置";
  if (s.status === "complete") return name + "完成";
  if (s.status === "paused") return "已暂停";
  if (s.startup) return reader ? s.startup : s.stateLabel;
  if (s.key === "vision" && reader) return "本地识别公式与表格";
  return s.status === "queued" ? "等待" + name : name + "中";
}

function taskCommand(job: Processing, stage: Stage, onSettings: () => void) {
  const id = job.documentId;
  if (stage.status === "waiting")
    return { icon: Settings2, label: "前往 AI 设置", run: onSettings };
  if (stage.status === "failed") {
    if (stage.key === "layout" && job.bookLayout) return;
    return {
      icon: RefreshCw,
      label: stages[stage.key].retry,
      run: () => api.process(id),
    };
  }
  if (stage.key !== "translation") return;
  if (stage.status === "paused") {
    if (job.manualTranslation)
      return {
        icon: Languages,
        label: "翻译",
        run: () => api.setAssistance(id, "start"),
      };
    return {
      icon: Play,
      label: "继续翻译",
      run: () => api.setAssistance(id, "resume"),
    };
  }
  // Mandatory layout cannot be paused. Pausing a scoped book request discards its scope.
  if (
    stage.status === "running" &&
    job.phase === "translating" &&
    job.enabled &&
    !job.translationScopeKind &&
    !job.bookLayout
  )
    return {
      icon: Pause,
      label: "暂停翻译",
      run: () => api.setAssistance(id, "pause"),
    };
}

function useTaskAction(
  job: Processing | undefined,
  stage: Stage | undefined,
  onSettings: () => void,
) {
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  useEffect(() => {
    lock.current = false;
    setBusy(false);
  }, [job?.documentId, job?.updatedAt, stage?.key, stage?.status]);
  if (!job || !stage) return;
  const command = taskCommand(job, stage, onSettings);
  if (!command) return;
  const { icon: Icon, label, run } = command;
  return (compact = false) => (
    <Button
      size={compact ? "icon-xs" : "xs"}
      variant={compact ? "ghost" : "secondary"}
      aria-label={label}
      title={label}
      className={compact ? "monitor-quick" : undefined}
      data-row-action
      disabled={busy}
      onClick={async (event) => {
        event.stopPropagation();
        if (lock.current) return;
        lock.current = true;
        setBusy(true);
        try {
          await run();
          if (stage.status !== "waiting") return; // Wait for the next task revision before allowing another write.
        } catch (e) {
          toast.error((e as Error).message);
        }
        lock.current = false;
        setBusy(false);
      }}
    >
      <Icon />
      {!compact && label}
    </Button>
  );
}

export function ProcessingMonitor({
  job,
  placement,
  title,
  onSettings,
}: MonitorProps) {
  const flow = job && pipeline(job);
  const current = flow?.current?.key;
  const [last, setLast] = useState(current);
  const [open, setOpen] = useState(false);
  const reduced = useReducedMotion();
  const reader = placement === "reader";
  const cover = placement === "cover";
  // Only a stage we actually displayed can leave. Keep an open popover
  // available through completion so it never disappears under the pointer.
  const leaving =
    !!last &&
    last !== current &&
    flow?.[last].status === "complete" &&
    !open &&
    !reduced &&
    (reader || cover);
  useEffect(() => {
    if (open && !current) return;
    if (!leaving) {
      setLast(current);
      return;
    }
    const timer = setTimeout(() => setLast(current), reader ? 420 : 750);
    return () => clearTimeout(timer);
  }, [current, open, leaving, reader]);
  const key = leaving ? last : (current ?? (open ? last : undefined));
  const stage = key && flow?.[key];
  const task =
    stage?.status === "failed" || stage?.status === "waiting"
      ? stage
      : flow?.translation;
  const action = useTaskAction(job, task, onSettings);
  if (!job || !flow) return null;
  const manual =
    !reader &&
    !current &&
    !open &&
    job.phase === "translating" &&
    flow.translation.status === "paused" &&
    (job.manualTranslation || job.startedAt);
  if (!stage && !manual)
    return cover && job.incomplete ? (
      <span className="cover-incomplete" title={job.warning || job.detail}>
        正文不完整
      </span>
    ) : null;
  return (
    <>
      {manual && (
        <span className={cover ? "cover-analyze" : undefined} data-row-action>
          {action?.()}
        </span>
      )}
      {stage && (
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
          data-row-action
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <Popover open={open} onOpenChange={setOpen}>
            <MonitorContent
              job={job}
              title={title}
              stage={stage}
              reader={reader}
              leaving={leaving}
              flow={flow}
              action={action}
            />
          </Popover>
        </div>
      )}
    </>
  );
}

function MonitorContent({
  job,
  title,
  stage,
  reader,
  leaving,
  flow,
  action,
}: {
  job: Processing;
  title: string;
  stage: Stage;
  reader: boolean;
  leaving: boolean;
  flow: ReturnType<typeof pipeline>;
  action: ReturnType<typeof useTaskAction>;
}) {
  const sampled = useHistory((state) => state.get(job.documentId));
  const data =
    sampled?.key === stage.key && sampled.status === stage.status
      ? sampled
      : undefined;
  const chart = throughput(stage, data);
  const label = shortLabel(stage, job, reader);
  const { key, done, total, value } = stage;
  const percent = value === null ? "—" : Math.floor(value) + "%";
  const rate =
    data?.current === undefined ? undefined : formatRate(key, data.current);
  return (
    <>
      <PopoverTrigger
        className="monitor-trigger"
        disabled={leaving}
        aria-label={[
          "查看实时处理监视器",
          title,
          label,
          total ? done + "/" + total : undefined,
          percent,
          rate,
        ]
          .filter(Boolean)
          .join("，")}
      />
      <div
        className="monitor-summary"
        key={key}
        data-active={!leaving && stage.status === "running"}
      >
        <div className="monitor-line" role="status">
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
          <ChevronDown aria-hidden size={13} />
          {!leaving &&
            (stage.status === "failed" || stage.status === "waiting") &&
            action?.(true)}
        </div>
        <MiniProgress label={label} stage={stage} chart={chart} />
      </div>
      <PopoverContent
        {...tone(stageTone(stage))}
        data-row-action
        className="processing-monitor"
        sideOffset={8}
        aria-label="实时处理监视器"
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        <ProcessingDetails
          stage={stage}
          title={title}
          flow={flow}
          data={data}
          chart={chart}
          action={action?.(true)}
        />
      </PopoverContent>
    </>
  );
}
