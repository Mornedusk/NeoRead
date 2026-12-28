import { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  Languages,
  RefreshCw,
  Settings2,
  Pause,
  Play,
} from "lucide-react";
import { create } from "zustand";
import type { Processing, ProcessingTelemetry } from "@neoread/core";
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
  stageTone,
  stages,
  throughput,
  type Stage,
  type StageKey,
} from "./processing-telemetry";

const activePollMs = 1200;
const idlePollMs = 10_000;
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

const useTelemetry = create<ReadonlyMap<string, ProcessingTelemetry>>(
  () => new Map(),
);

function publishSnapshot(rows: Processing[]) {
  const previous = useTelemetry.getState();
  const next = new Map<string, ProcessingTelemetry>();
  const jobs = rows.map(({ telemetry, ...job }) => {
    if (telemetry) {
      const old = previous.get(job.documentId);
      next.set(
        job.documentId,
        old && JSON.stringify(old) === JSON.stringify(telemetry)
          ? old
          : telemetry,
      );
    }
    return job;
  });
  useTelemetry.setState(next, true);
  return jobs;
}

export function useProcessing() {
  const [jobs, setJobs] = useState<Processing[]>([]);
  const [error, setError] = useState("");
  const snapshot = useRef("[]");
  const lastError = useRef("");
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
        const rows = await api.processing(signal);
        if (signal.aborted) return;
        // The server returns ordered JSON records, including independent book layout progress.
        const next = publishSnapshot(rows);
        const encoded = JSON.stringify(next);
        if (encoded !== snapshot.current) {
          snapshot.current = encoded;
          setJobs(next);
        }
        interval = next.some(isActive) ? activePollMs : idlePollMs;
        reportError("");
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
      if (document.visibilityState === "hidden") {
        stop();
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
      useTelemetry.setState(new Map(), true);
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
  if (s.status === "waiting") return s.stateLabel;
  if (s.status === "complete") return name + "完成";
  if (s.status === "paused") return "已暂停";
  if (s.startup) return reader ? s.startup : s.stateLabel;
  if (s.key === "vision" && reader) return "本地识别公式与表格";
  return s.status === "queued" ? "等待" + name : name + "中";
}

function taskCommand(job: Processing, stage: Stage, onSettings: () => void) {
  const id = job.documentId;
  if (stage.status === "waiting" && stage.key === "translation")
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

function useTaskAction(job: Processing | undefined, onSettings: () => void) {
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  useEffect(() => {
    lock.current = false;
    setBusy(false);
  }, [
    job?.documentId,
    job?.updatedAt,
    job?.status,
    job?.converting?.status,
    job?.translating?.status,
    job?.bookLayout?.status,
  ]);
  return (stage: Stage, compact = false) => {
    if (!job) return;
    const command = taskCommand(job, stage, onSettings);
    if (!command) return;
    const { icon: Icon, label, run } = command;
    return (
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
  };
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
  const [selected, setSelected] = useState<StageKey>();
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
  const action = useTaskAction(job, onSettings);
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
          {action(flow.translation)}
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
          <Popover
            open={open}
            onOpenChange={(next) => {
              setOpen(next);
              if (!next) setSelected(undefined);
            }}
          >
            <MonitorContent
              job={job}
              title={title}
              stage={stage}
              reader={reader}
              leaving={leaving}
              flow={flow}
              details={selected ? flow[selected] : stage}
              onSelect={setSelected}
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
  details,
  onSelect,
  action,
}: {
  job: Processing;
  title: string;
  stage: Stage;
  reader: boolean;
  leaving: boolean;
  flow: ReturnType<typeof pipeline>;
  details: Stage;
  onSelect: (key: StageKey) => void;
  action: ReturnType<typeof useTaskAction>;
}) {
  const telemetry = useTelemetry((state) => state.get(job.documentId));
  const data = telemetry?.[stage.key] ?? stage.telemetry;
  details = {
    ...details,
    telemetry: telemetry?.[details.key] ?? details.telemetry,
  };
  const chart = throughput({ ...stage, telemetry: data });
  const label = shortLabel(stage, job, reader);
  const { key, done, total, value } = stage;
  const percent = value === null ? "—" : Math.floor(value) + "%";
  const rate =
    data?.currentRate === undefined
      ? undefined
      : formatRate(key, data.currentRate);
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
            action(stage, true)}
        </div>
        <MiniProgress label={label} stage={stage} chart={chart} />
      </div>
      <PopoverContent
        {...tone(stageTone(details))}
        data-row-action
        className="processing-monitor"
        sideOffset={8}
        aria-label="实时处理监视器"
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        <ProcessingDetails
          stage={details}
          title={title}
          flow={flow}
          onSelect={onSelect}
          action={action(details, true)}
        />
      </PopoverContent>
    </>
  );
}
