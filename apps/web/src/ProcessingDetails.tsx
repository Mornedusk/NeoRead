import { useId, type ReactNode } from "react";
import { Check } from "lucide-react";
import { PopoverTitle } from "@neoread/ui/components/popover";
import { tone } from "./tone";
import { useReaderStore, translationAssistant } from "./store";
import {
  elapsedClock,
  formatRate,
  formatTime,
  stageTone,
  stages,
  type Stage,
  type StageKey,
  type pipeline,
  throughput,
} from "./processing-telemetry";

function Engine({ stage }: { stage: Stage }) {
  const config = useReaderStore((s) => s.aiConfig);
  const provider = config && translationAssistant(config);
  const name = useReaderStore(
    (s) => s.providers.find((p) => p.id === provider)?.name,
  );
  if (stage.key === "layout")
    return <span title="本地版面流水线">PP-DocLayoutV4</span>;
  if (stage.key === "vision")
    return <span title="本地视觉模型">PaddleOCR-VL</span>;
  if (!name || !provider)
    return <>{config?.translationPaused ? "翻译已暂停" : "未配置助手"}</>;
  return (
    <span title="当前翻译配置">
      {name} · {config.translationModels?.[provider] || "默认模型"}
    </span>
  );
}

type Chart = ReturnType<typeof throughput>;

// The compact and expanded charts share the same measured profile.
export function MiniProgress({
  stage,
  chart,
  label,
}: {
  stage: Stage;
  chart: Chart;
  label: string;
}) {
  const { points, progress } = chart;
  const ridge = points.map((p) => p.x + "% " + p.y + "%").join(",");
  return (
    <div
      className="monitor-mini"
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={stage.value ?? undefined}
    >
      <div className="monitor-fill" style={{ width: progress + "%" }} />
      {ridge && (
        <div
          className="monitor-ridge"
          style={{
            clipPath: `polygon(${points[0].x}% 100%,${ridge},${progress}% 100%)`,
          }}
        />
      )}
    </div>
  );
}

function RateChart({ stage, chart }: { stage: Stage; chart: Chart }) {
  const gradient = useId();
  const { points, progress } = chart;
  const line = points.map((p) => p.x * 3.5 + "," + p.y).join(" ");
  const front = progress * 3.5;
  const end = points.at(-1);
  const rate =
    stage.status === "running"
      ? formatRate(stage.key, stage.telemetry?.currentRate)
      : stage.stateLabel;
  return (
    <div className="monitor-chart">
      <div className="monitor-fill" style={{ width: progress + "%" }} />
      <svg
        viewBox="0 0 350 100"
        role="img"
        aria-label={stages[stage.key].label + "进度与速率"}
      >
        <defs>
          <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
            <stop stopColor="currentColor" stopOpacity=".54" />
            <stop offset="1" stopColor="currentColor" stopOpacity=".16" />
          </linearGradient>
        </defs>
        {line && (
          <>
            <polygon
              fill={"url(#" + gradient + ")"}
              points={points[0].x * 3.5 + ",100 " + line + " " + front + ",100"}
            />
            <polyline
              points={line}
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              vectorEffect="non-scaling-stroke"
              strokeLinejoin="round"
            />
          </>
        )}
        <line
          className="monitor-axis"
          x1="0"
          x2="350"
          y1="99.5"
          y2="99.5"
          vectorEffect="non-scaling-stroke"
        />
        {progress > 0 && (
          <line
            x1={front}
            x2={front}
            y1={0}
            y2={100}
            stroke="currentColor"
            strokeWidth="1.5"
            vectorEffect="non-scaling-stroke"
          />
        )}
      </svg>
      {end && (
        <div className="monitor-guide" style={{ top: end.y + "%" }}>
          <i style={{ left: end.x + "%" }} />
        </div>
      )}
      <span
        className="monitor-speed"
        data-left={progress > 70}
        style={{ top: "clamp(14px, " + (end?.y ?? 100) + "%, 100% - 14px)" }}
      >
        {rate}
      </span>
    </div>
  );
}

export function ProcessingDetails({
  title,
  stage,
  flow,
  onSelect,
  action,
}: {
  title: string;
  stage: Stage;
  flow: ReturnType<typeof pipeline>;
  onSelect: (key: StageKey) => void;
  action: ReactNode;
}) {
  const { key, status, done, total, value, telemetry: data } = stage;
  const { label, unit } = stages[key];
  const eta =
    status === "running" &&
    data?.totalFinalized &&
    data.currentRate > 0 &&
    total > done
      ? "约 " + formatTime((total - done) / data.currentRate)
      : "—";
  return (
    <>
      <div className="monitor-heading">
        <PopoverTitle className="min-w-0 flex-1 truncate" title={title}>
          {title}
        </PopoverTitle>
        <span
          {...tone(stageTone(stage))}
          className="tone-soft rounded-full px-2 py-1 text-xs"
        >
          {label}
        </span>
        <strong>
          {value === null ? stage.stateLabel : Math.floor(value) + "%"}
        </strong>
        {action}
      </div>
      <RateChart stage={stage} chart={throughput(stage)} />
      <dl className="monitor-metrics">
        <div>
          <dt>已完成 / 总量</dt>
          <dd>
            {done} / {total || "—"} {unit}
            <small>
              剩余 {total ? Math.max(0, total - done) + " " + unit : "—"}
            </small>
          </dd>
        </div>
        <div>
          <dt>预计剩余</dt>
          <dd>
            {eta}
            <small>
              已用 {data ? elapsedClock(data.elapsedMs / 1000) : "—"}
            </small>
          </dd>
        </div>
        <div>
          <dt>平均速度</dt>
          <dd>
            {data?.averageRate === undefined
              ? "—"
              : formatRate(key, data.averageRate)}
            <small>
              峰值{" "}
              {data?.peakRate === undefined
                ? "—"
                : formatRate(key, data.peakRate)}
            </small>
          </dd>
        </div>
      </dl>
      <ol className="monitor-stages">
        {[flow.layout, flow.vision, flow.translation].map((step) => (
          <li
            key={step.key}
            {...tone(stageTone(step))}
            aria-current={key === step.key ? "step" : undefined}
          >
            <button
              type="button"
              aria-pressed={key === step.key}
              onClick={() => onSelect(step.key)}
            >
              {stages[step.key].short}
              {step.status === "complete" && !step.partial ? (
                <Check size={13} aria-label="已完成" />
              ) : step.status === "running" && step.value !== null ? (
                Math.floor(step.value) + "%"
              ) : (
                step.stateLabel
              )}
            </button>
          </li>
        ))}
      </ol>
      <div className="monitor-engine">
        {key === "translation" ? "当前翻译配置" : "执行引擎"} ·{" "}
        <Engine stage={stage} />
      </div>
      {stage.detail && status !== "running" && (
        <p className="text-xs wrap-anywhere text-muted-foreground">
          {stage.detail}
        </p>
      )}
    </>
  );
}
