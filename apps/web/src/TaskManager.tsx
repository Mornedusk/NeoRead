import {
  Component,
  createRef,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import { createPortal } from "react-dom";
import {
  Activity,
  Check,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  Ellipsis,
  Pause,
  X,
} from "lucide-react";
import type { Document as Paper, Processing } from "@neoread/core";
import { Button } from "@neoread/ui/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@neoread/ui/components/dropdown-menu";
import { toast } from "sonner";
import { deviceLabels, engineInterval, phases } from "./engine-status";
import { useSettingsSnapshot } from "./useSettingsSnapshot";
import type { SettingsTarget } from "./settings-destinations";
import { useTaskSlots } from "./TaskSlot";
import { readable } from "./paper-open";
import { tone } from "./tone";
import {
  MiniProgress,
  ProcessingDetails,
  StageSelector,
  stageEta,
} from "./ProcessingDetails";
import { TaskAction } from "./ProcessingStatus";
import {
  formatRate,
  pipeline,
  stageTone,
  stages,
  throughput,
} from "./processing-telemetry";
import {
  clearCompleted,
  processingClient,
  expandTask,
  openTaskCenter,
  refreshProcessing,
  runBatch,
  useTaskCenter,
  useTelemetry,
  type TaskRound,
  type BatchCommand,
} from "./processing-center";

type Actions = {
  openDocument: (doc: Paper) => void;
  openSettings: (target: SettingsTarget) => void;
};

const batchLabels = {
  pause: "暂停可暂停翻译",
  resume: "继续已暂停翻译",
  retry: "重试可重试失败项",
};
function summarize(live: TaskRound[]) {
  const groups: TaskRound[][] = [[], [], []];
  const commands: Record<BatchCommand, Processing[]> = {
    pause: [],
    resume: [],
    retry: [],
  };
  let running = 0,
    queued = 0,
    failed = false;
  for (const round of live) {
    const flow = pipeline(round.job);
    if (flow.running) running++;
    else if (flow.active) queued++;
    failed ||= flow.failed;
    groups[flow.needsAttention ? 0 : flow.paused && !flow.active ? 2 : 1].push(
      round,
    );
    for (const command of Object.values(flow.commands)) {
      if (command === "pause" || command === "resume" || command === "retry")
        commands[command].push(round.job);
    }
  }
  return { groups, commands, running, queued, failed };
}

function BatchMenu({
  commands,
}: {
  commands: ReturnType<typeof summarize>["commands"];
}) {
  const disabled = useTaskCenter((s) => !!s.batch || !!s.error);
  const locks = useTaskCenter((s) => s.locks);
  const options = (Object.keys(commands) as BatchCommand[]).flatMap(
    (command) => {
      const jobs = commands[command].filter(
        (job) => !locks.has(job.documentId),
      );
      return jobs.length ? [{ command, jobs }] : [];
    },
  );
  if (!options.length) return null;
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="批量操作"
            disabled={disabled}
          />
        }
      >
        <Ellipsis />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto">
        {options.map(({ command, jobs }) => (
          <DropdownMenuItem
            key={command}
            disabled={disabled}
            onClick={async () => {
              const result = await runBatch(jobs, command);
              const message = `成功 ${result.success} · 跳过 ${result.skipped} · 失败 ${result.failed}`;
              if (result.failed) toast.warning(message);
              else toast.success(message);
            }}
          >
            {batchLabels[command]}（{jobs.length}）
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function EnginePill({
  active,
  openSettings,
}: {
  active: boolean;
  openSettings: Actions["openSettings"];
}) {
  const api = processingClient();
  const { snapshot, error } = useSettingsSnapshot(
    active,
    api.localEngine,
    engineInterval,
  );
  let label = error ? "读取失败" : "读取中…";
  if (snapshot && !error) {
    const {
      devices,
      cpuName,
      phase,
      active: plan,
      inFlight,
      effective,
    } = snapshot;
    const labels = deviceLabels(devices, cpuName);
    label = phases[phase];
    if (plan && phase !== "stopped") {
      const device = labels.get(plan.device) ?? "原设备";
      const usage = `${device} · ${inFlight}/${plan.slots} 槽`;
      label = phase === "ready" ? usage : label + " · " + usage;
      if (plan.device !== effective.device || plan.slots !== effective.slots)
        label +=
          " → " +
          (labels.get(effective.device) ?? "原设备") +
          " · " +
          effective.slots +
          " 槽";
    }
  }
  return (
    <Button
      variant="ghost"
      size="xs"
      className="task-engine"
      title={"本地识别 · " + label + "，打开本地引擎设置"}
      onClick={() =>
        openSettings({ tab: "engine", anchor: "settings-engine-hardware" })
      }
    >
      <span className="truncate">本地识别 · {label}</span>
    </Button>
  );
}

function TaskRow({
  doc,
  round,
  frozen,
  canOpen,
  openDocument,
  openSettings,
}: Actions & {
  doc: Paper;
  round: TaskRound;
  frozen: boolean;
  canOpen: boolean;
}) {
  const { id, job } = round;
  const selected = useTaskCenter((s) => s.expanded[id]);
  const focused = useTaskCenter((s) => s.focusedId === id);
  const telemetry = useTelemetry((s) =>
    frozen ? job.telemetry : s.get(job.documentId),
  );
  const flow = pipeline({ ...job, telemetry });
  const key = selected && selected !== "current" ? selected : round.stage;
  const stage = flow[key];
  const { done, total, status } = stage;
  const { label, unit } = stages[key];
  const eta = stageEta(stage);
  const Chevron = selected ? ChevronUp : ChevronDown;
  const speed = status === "running" ? stage.telemetry?.currentRate : undefined;
  return (
    <article
      className="task-row"
      data-round={id}
      data-focused={focused || undefined}
      data-frozen={frozen || undefined}
      {...tone(stageTone(stage))}
      tabIndex={-1}
      aria-label={doc.title}
    >
      <div className="task-line">
        <h4 className="min-w-0 flex-1">
          <button
            type="button"
            className="task-title truncate"
            disabled={!canOpen}
            title={canOpen ? doc.title : "解析完成后可打开"}
            onClick={() => openDocument(doc)}
          >
            {doc.title}
          </button>
        </h4>
        {!frozen && (
          <TaskAction
            job={job}
            stage={stage}
            onSettings={() =>
              openSettings({ tab: "agent", anchor: "settings-task-models" })
            }
          />
        )}
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={(selected ? "收起" : "展开") + doc.title}
          aria-expanded={!!selected}
          aria-controls={"task-details-" + id}
          onClick={() => expandTask(id, selected ? undefined : "current")}
        >
          <Chevron />
        </Button>
      </div>
      <StageSelector
        selected={key}
        flow={flow}
        onSelect={(k) => expandTask(id, k)}
      />
      <div className="task-measure">
        <span className="truncate">
          {label} {total ? `${done}/${total} ${unit}` : stage.stateLabel}
        </span>
        {speed !== undefined && <span>{formatRate(key, speed)}</span>}
        {eta && <span>{eta}</span>}
        {stage.partial && <span>已保留原图 {stage.failed} 块</span>}
        {frozen && job.manualTranslation && <span>解析完成 · 未翻译</span>}
      </div>
      <MiniProgress label={label} stage={stage} chart={throughput(stage)} />
      <div id={"task-details-" + id} hidden={!selected}>
        {selected && <ProcessingDetails stage={stage} />}
      </div>
    </article>
  );
}

// Moving a keyed row into another group can defeat native scroll anchoring.
// Capture the visible comparison before React moves any of its DOM nodes.
type ScrollAnchor = {
  row: HTMLElement;
  top: number;
  focus: HTMLElement | null;
};
class TaskList extends Component<
  { children: ReactNode },
  object,
  ScrollAnchor | null
> {
  private list = createRef<HTMLDivElement>();
  getSnapshotBeforeUpdate() {
    const list = this.list.current!;
    const bounds = list.getBoundingClientRect();
    for (const row of list.querySelectorAll<HTMLElement>(
      ".task-row:has(.task-details)",
    )) {
      const { top, bottom } = row.getBoundingClientRect();
      if (top >= bounds.bottom || bottom <= bounds.top) continue;
      const focus = document.activeElement;
      return {
        row,
        top,
        focus:
          focus instanceof HTMLElement && row.contains(focus) ? focus : null,
      };
    }
    return null;
  }
  componentDidUpdate(
    _props: unknown,
    _state: unknown,
    anchor: ScrollAnchor | null,
  ) {
    if (!anchor?.row.isConnected) return;
    this.list.current!.scrollTop +=
      anchor.row.getBoundingClientRect().top - anchor.top;
    if (document.activeElement === document.body && anchor.focus?.isConnected)
      anchor.focus.focus({ preventScroll: true });
  }
  render() {
    return (
      <div className="task-list" ref={this.list}>
        {this.props.children}
      </div>
    );
  }
}

function ProgressError() {
  const updated = useTaskCenter((s) => s.updated);
  return (
    <div className="task-line task-error" role="status">
      进度更新失败{" "}
      {updated && (
        <span>上次更新 {new Date(updated).toLocaleTimeString()}</span>
      )}
      <Button
        size="xs"
        variant="outline"
        onClick={() => void refreshProcessing()}
      >
        重试
      </Button>
    </div>
  );
}

export function TaskManager({
  documents,
  jobsById,
  tabsShown,
  reading,
  settingsOpen,
  openDocument,
  openSettings,
}: Actions & {
  documents: Paper[];
  jobsById: Map<string, Processing>;
  tabsShown: boolean;
  reading: boolean;
  settingsOpen?: boolean;
}) {
  const slot = useTaskSlots(
    (s) =>
      (reading && s.immersive) ||
      (tabsShown ? s.tabs : reading ? s.reader : s.library),
  );
  const open = useTaskCenter((s) => s.open);
  const live = useTaskCenter((s) => s.live);
  const history = useTaskCenter((s) => s.history);
  const completed = useTaskCenter((s) => s.completed);
  const error = useTaskCenter((s) => s.error);
  const loading = useTaskCenter((s) => s.updated === undefined);
  const focusRequest = useTaskCenter((s) => s.focusRequest);
  const docs = useMemo(
    () => new Map(documents.map((doc) => [doc.id, doc])),
    [documents],
  );
  const { groups, running, queued, failed, commands } = useMemo(
    () => summarize(live),
    [live],
  );
  const active = running + queued;
  const count = history.length;
  const attention = groups[0].length;
  const paused = groups[2].length;
  const waiting = groups[1].length > 0 && !active;
  const summary = active
    ? active + " 篇活动中"
    : attention
      ? attention + " 篇待处理"
      : paused
        ? paused + " 篇已暂停"
        : waiting
          ? "等待版面"
          : count
            ? "本次完成 " + count + " 篇"
            : "空闲";
  const warning = !!error || attention > 0;
  const description =
    [
      error && "进度更新失败",
      attention && attention + " 篇待处理",
      active && `运行 ${running} 篇，排队 ${queued} 篇`,
      paused && paused + " 篇已暂停",
    ]
      .filter(Boolean)
      .join("，") || (completed ? "全部完成" : summary);
  const anchor = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  function close() {
    const { trigger } = useTaskCenter.getState();
    useTaskCenter.setState({
      open: false,
      trigger: undefined,
      focusedId: undefined,
    });
    if (
      trigger?.isConnected &&
      !trigger.closest("[hidden],[inert],[data-background]")
    )
      trigger.focus({ preventScroll: true });
    if (!trigger || document.activeElement !== trigger)
      anchor.current?.focus({ preventScroll: true });
  }
  useLayoutEffect(() => {
    if (!open || !slot) return;
    const position = () => {
      const rect = anchor.current?.getBoundingClientRect();
      if (!rect || !panel.current) return;
      panel.current.style.setProperty(
        "--task-top",
        Math.max(12, rect.bottom + 8) + "px",
      );
      panel.current.style.right =
        Math.max(
          12,
          Math.min(window.innerWidth - rect.right, window.innerWidth - 460),
        ) + "px";
    };
    position();
    window.addEventListener("resize", position);
    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(position)
        : undefined;
    observer?.observe(slot);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", position);
    };
  }, [slot, open]);
  useLayoutEffect(() => {
    if (!open) return;
    const { focusedId } = useTaskCenter.getState();
    const row = panel.current?.querySelector<HTMLElement>(
      `[data-round="${focusedId}"]`,
    );
    (row ?? title.current)?.focus({ preventScroll: true });
    row?.scrollIntoView?.({ block: "nearest", behavior: "instant" });
    if (!focusedId) return;
    const timer = setTimeout(
      () => useTaskCenter.setState({ focusedId: undefined }),
      1800,
    );
    return () => clearTimeout(timer);
  }, [open, focusRequest]);
  useEffect(() => {
    if (!open) return;
    function escape(event: KeyboardEvent) {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        (event.target instanceof Element &&
          event.target.closest(
            "input,textarea,[contenteditable=true],[role=textbox]",
          )) ||
        document.querySelector(
          "[role=menu],[role=dialog]:not([data-neoread-library-detail]),[role=alertdialog],[role=listbox]",
        )
      )
        return;
      event.preventDefault();
      close();
    }
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [open]);

  return (
    <>
      {slot &&
        createPortal(
          <Button
            ref={anchor}
            size="icon-sm"
            variant="ghost"
            className="task-toggle"
            aria-label={"处理任务，" + description}
            title={"处理任务 · " + description}
            aria-expanded={open}
            aria-controls="processing-center"
            {...tone(
              warning
                ? failed || error
                  ? "critical"
                  : "attention"
                : completed
                  ? "positive"
                  : undefined,
            )}
            data-active={!!active || undefined}
            onClick={(e) =>
              open
                ? close()
                : openTaskCenter(undefined, undefined, e.currentTarget)
            }
          >
            {completed && !warning ? (
              <Check aria-label="全部完成" />
            ) : (
              <Activity />
            )}
            {warning ? (
              <CircleAlert className="task-alert" />
            ) : active ? (
              <span>{active > 99 ? "99+" : active}</span>
            ) : paused ? (
              <Pause />
            ) : null}
          </Button>,
          slot,
        )}
      {open && (
        <section
          ref={panel}
          className="task-panel"
          id="processing-center"
          role="region"
          aria-labelledby="task-heading"
        >
          <header>
            <div className="task-line">
              <h2 ref={title} tabIndex={-1} id="task-heading">
                处理任务
              </h2>
              <span className="task-summary" role="status">
                {summary}
              </span>
              <div className="flex-1" />
              <BatchMenu commands={commands} />
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="关闭处理任务"
                onClick={close}
              >
                <X />
              </Button>
            </div>
            <div className="task-line task-stats">
              <span>
                {running} 运行 · {queued} 排队
              </span>
              <EnginePill active={!settingsOpen} openSettings={openSettings} />
            </div>
            {error && <ProgressError />}
          </header>
          <TaskList>
            {!live.length && !count && !error && (
              <p className="task-empty">
                {loading ? "正在读取进度…" : "当前没有处理任务"}
              </p>
            )}
            {[...groups, history].flatMap((rounds, index) => {
              if (!rounds.length) return [];
              const frozen = rounds === history;
              return [
                <div key={"group-" + index} className="task-line task-group">
                  <h3>
                    {["待处理", "进行中", "已暂停", "本次已完成"][index]}（
                    {rounds.length}）
                  </h3>
                  {frozen && (
                    <Button variant="ghost" size="xs" onClick={clearCompleted}>
                      清空本次已完成
                    </Button>
                  )}
                </div>,
                ...rounds.map((round) => {
                  const doc = docs.get(round.job.documentId);
                  return (
                    doc && (
                      <TaskRow
                        key={round.id}
                        doc={doc}
                        round={round}
                        frozen={frozen}
                        canOpen={!!readable(doc, jobsById.get(doc.id))}
                        openDocument={openDocument}
                        openSettings={openSettings}
                      />
                    )
                  );
                }),
              ];
            })}
          </TaskList>
        </section>
      )}
    </>
  );
}
