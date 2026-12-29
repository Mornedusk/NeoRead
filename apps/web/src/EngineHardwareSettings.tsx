import { useEffect, useState } from "react";
import {
  api,
  type DeviceInfo,
  type EnginePlan,
  type EnginePreference,
  type EngineStatus,
} from "@neoread/api";
import { Button } from "@neoread/ui/components/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@neoread/ui/components/select";
import { tone } from "./tone";
import { useSettingsSnapshot } from "./useSettingsSnapshot";

const automatic: EnginePreference = { device: "auto", slots: 0 };
const slotOptions = Array.from({ length: 13 }, (_, slots) => ({
  value: String(slots),
  label: slots ? String(slots) : "自动",
}));
const phases = {
  stopped: "待启动",
  starting: "正在启动",
  ready: "就绪",
  draining: "正在切换",
  stopping: "正在停止",
};
const probeErrors = {
  ok: "",
  unconfigured: "当前环境未配置本地识别引擎",
  timeout: "设备检测超时",
  start_failed: "无法启动设备检测",
  exit_error: "设备检测异常退出",
  invalid_output: "无法读取设备检测结果",
};

function interval(status: EngineStatus) {
  return status.probing || !["ready", "stopped"].includes(status.phase)
    ? 1000
    : 10000;
}

function samePreference(a: EnginePreference, b: EnginePreference) {
  return a.device === b.device && a.slots === b.slots;
}

function deviceLabels(devices: DeviceInfo[], cpuName: string) {
  const labels = new Map([
    ["auto", "自动"],
    ["cpu", cpuName ? `CPU · ${cpuName}` : "CPU"],
  ]);
  const counts = new Map<string, number>();
  for (const { name } of devices) counts.set(name, (counts.get(name) ?? 0) + 1);
  const seen = new Map<string, number>();
  for (const { id, name } of devices) {
    const index = (seen.get(name) ?? 0) + 1;
    seen.set(name, index);
    labels.set(id, counts.get(name)! > 1 ? `${name} · 设备 ${index}` : name);
  }
  return labels;
}

function EngineSelect({
  id,
  label,
  options,
  value,
  disabled,
  description,
  onChange,
}: {
  id: string;
  label: string;
  options: { value: string; label: string; disabled?: boolean }[];
  value: string;
  disabled: boolean;
  description?: string;
  onChange: (value: string) => void;
}) {
  const current = options.find((option) => option.value === value)?.label;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <label htmlFor={id} id={id + "-label"} className="text-sm">
        {label}
      </label>
      <Select
        items={options}
        value={value}
        disabled={disabled}
        onValueChange={(v) => {
          if (v !== null) onChange(v);
        }}
      >
        <SelectTrigger
          id={id}
          aria-labelledby={id + "-label"}
          aria-describedby={description}
          className="w-60 max-w-full min-w-0"
          title={current}
        >
          <SelectValue className="min-w-0">
            <span className="truncate">{current}</span>
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem
              key={option.value}
              value={option.value}
              disabled={option.disabled}
              className="[&>span]:min-w-0"
            >
              <span className="truncate" title={option.label}>
                {option.label}
              </span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

function HardwareSession({ active }: { active: boolean }) {
  const {
    snapshot: status,
    error,
    busy,
    run,
    retry,
  } = useSettingsSnapshot(active, api.localEngine, interval);
  const [draft, setDraft] = useState<EnginePreference>();
  const [result, setResult] = useState<"applied" | "detected" | "unsaved">();
  const preference = draft ?? status?.preference;
  const dirty = !!(
    draft &&
    status &&
    !samePreference(draft, status.preference)
  );
  useEffect(() => {
    if (draft && !dirty) setDraft(undefined);
  }, [draft, dirty]);
  const labels = deviceLabels(status?.devices ?? [], status?.cpuName ?? "");
  const plan = ({ device, slots }: EnginePlan) =>
    `${labels.get(device) ?? "原设备"} · ${slots} 槽`;
  const missing = [preference?.device, status?.preference.device].find(
    (device) => device && !labels.has(device),
  );
  const environment = status?.slotSource === "environment";
  const invalid = status?.preferenceState === "invalid";
  const disabled =
    busy || !!status?.probing || status?.preferenceState === "unavailable";
  const draining = status?.phase === "draining";
  const summary =
    status &&
    (draining && status.inFlight
      ? `正在完成 ${status.inFlight} 个任务，随后切换到 ${plan(status.effective)}`
      : `${phases[status.phase]} · ${plan(status.effective)}`);
  const announcement =
    !error &&
    !busy &&
    (result === "applied"
      ? "已应用"
      : result === "detected" && status?.probe === "ok" && "检测完成");
  function edit(value: EnginePreference) {
    setResult(undefined);
    setDraft(value);
  }
  function apply(value: EnginePreference) {
    setResult(undefined);
    function saved() {
      setDraft(undefined);
      setResult("applied");
    }
    void run(
      () => api.configureLocalEngine(value),
      saved,
      (next) => {
        if (
          next.preferenceState !== "ok" ||
          !samePreference(next.preference, value)
        )
          setResult("unsaved");
        else saved();
      },
    );
  }
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-medium">硬件与加速</h3>
        <span
          role="status"
          className="tone-ink ml-auto text-xs"
          {...tone(announcement ? "positive" : undefined)}
        >
          {announcement}
        </span>
        <Button
          variant="outline"
          size="sm"
          disabled={busy || status?.probing}
          onClick={() => {
            setResult(undefined);
            void run(
              () => api.reprobeLocalEngine(),
              (next) => {
                if (next.probe === "ok" && !next.probing) setResult("detected");
              },
            );
          }}
        >
          重新检测
        </Button>
      </div>
      <div
        className="space-y-2 text-xs text-muted-foreground"
        data-settings-loading={(!status && !error) || undefined}
        aria-busy={busy || status?.probing || (!status && !error)}
      >
        <p
          className="tone-ink min-h-5 truncate text-sm"
          title={summary}
          {...tone(status?.phase === "ready" ? "positive" : undefined)}
        >
          {busy && !error
            ? "处理中…"
            : (summary ?? (error ? "无法获取引擎状态" : "检测中…"))}
        </p>
        {status && (
          <>
            {draining && status.active && (
              <p className="truncate" title={plan(status.active)}>
                正在退出 · {plan(status.active)}
              </p>
            )}
            {status.devices.map((device) => (
              <div
                key={device.id}
                className="flex flex-wrap justify-between gap-x-3 gap-y-1"
              >
                <span
                  className="truncate text-foreground"
                  title={labels.get(device.id)}
                >
                  {labels.get(device.id)}
                </span>
                <span className="tabular-nums">
                  {device.dedicated
                    ? `可用 / 总显存 · ${device.freeMiB} / ${device.totalMiB} MiB`
                    : `设备报告内存 · ${device.totalMiB} MiB`}
                </span>
              </div>
            ))}
            {status.probe === "ok" && !status.devices.length && (
              <p>未检测到 GPU</p>
            )}
            <p>
              {status.probing
                ? "检测中…"
                : status.detectedAt && (
                    <>
                      上次检测{" "}
                      <time dateTime={status.detectedAt}>
                        {new Date(status.detectedAt).toLocaleString()}
                      </time>
                    </>
                  )}
            </p>
            {status.probe !== "ok" && (
              <p role="alert" className="tone-ink" {...tone("critical")}>
                {probeErrors[status.probe]}
                {status.detectedAt ? "，沿用上次结果。" : "。"}
              </p>
            )}
            {status.warnings.includes("invalid_env_slots") && (
              <p className="tone-ink" {...tone("attention")}>
                环境变量指定的槽数无效，已忽略。
              </p>
            )}
            {status.warnings.includes("launch_downgrade") && (
              <p className="tone-ink break-all" {...tone("attention")}>
                {plan(status.requested)} 启动失败，已降级至{" "}
                {plan(status.effective)}。
              </p>
            )}
            {invalid && (
              <p role="alert" className="tone-ink" {...tone("critical")}>
                本机引擎设置已损坏，应用设置即可修复。
              </p>
            )}
            {status.preferenceState === "unavailable" && (
              <p role="alert" className="tone-ink" {...tone("critical")}>
                本机引擎设置不可用，暂时无法保存。
              </p>
            )}
          </>
        )}
      </div>
      {status && preference && (
        <>
          <p className="text-xs text-muted-foreground" id="engine-scope">
            用于本地文字、公式和表格识别
          </p>
          <EngineSelect
            id="engine-device"
            label="计算设备"
            disabled={disabled}
            value={preference.device}
            description={
              missing ? "engine-scope engine-missing" : "engine-scope"
            }
            options={[
              ...Array.from(labels, ([value, label]) => ({ value, label })),
              ...(missing
                ? [
                    {
                      value: missing,
                      label: "原设备暂不可用",
                      disabled: true,
                    },
                  ]
                : []),
            ]}
            onChange={(device) => edit({ ...preference, device })}
          />
          {(missing || status.warnings.includes("device_missing")) && (
            <p
              id="engine-missing"
              className="tone-ink break-all text-xs"
              {...tone("attention")}
            >
              原设备暂不可用，暂用 {plan(status.effective)}。请重新检测。
            </p>
          )}
          <EngineSelect
            id="engine-slots"
            label="并发槽数"
            disabled={disabled || environment}
            description={environment ? "engine-environment" : "engine-scope"}
            options={slotOptions}
            value={String(
              environment ? status.requested.slots : preference.slots,
            )}
            onChange={(slots) => edit({ ...preference, slots: Number(slots) })}
          />
          {environment && (
            <p
              id="engine-environment"
              className="text-xs text-muted-foreground"
            >
              环境指定 {status.requested.slots} 槽，当前{" "}
              {status.effective.slots} 槽。
            </p>
          )}
          {(dirty || invalid || !samePreference(preference, automatic)) && (
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                size="sm"
                variant="ghost"
                disabled={disabled || samePreference(preference, automatic)}
                onClick={() => edit(automatic)}
              >
                恢复自动
              </Button>
              <Button
                size="sm"
                disabled={disabled || !!error || (!dirty && !invalid)}
                onClick={() => apply(preference)}
              >
                应用
              </Button>
            </div>
          )}
        </>
      )}
      {result === "unsaved" && !error && (dirty || invalid) && (
        <p role="alert" className="text-xs text-destructive">
          设置未保存，请重新应用。
        </p>
      )}
      {error && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 text-xs text-destructive"
        >
          {error}
          <Button variant="outline" size="sm" onClick={retry}>
            重试
          </Button>
        </div>
      )}
    </>
  );
}

export function EngineHardwareSettings({
  open,
  active,
}: {
  open: boolean;
  active: boolean;
}) {
  return (
    <section
      id="settings-engine-hardware"
      data-settings-block
      className="min-w-0 space-y-3"
    >
      {open && <HardwareSession active={active} />}
    </section>
  );
}
