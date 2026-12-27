import { HarnessIcon } from "./HarnessIcon";
import { useState, useEffect } from "react";
import { api } from "@neoread/api";
import type { AIConfig, AgentModel, ModelTask, Provider } from "@neoread/core";
import { Button } from "@neoread/ui/components/button";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "@neoread/ui/components/select";
import { toast } from "sonner";
import { useReaderStore } from "./store";

export async function saveConfig(change: (latest: AIConfig) => AIConfig) {
  const store = useReaderStore.getState();
  if (!store.aiConfig || store.aiModelSaving) return false;
  store.setAIModelSaving(true);
  try {
    const latest = await api.aiConfig();
    store.setAIConfig(await api.saveAIConfig(change(latest)));
    return true;
  } catch (error) {
    toast.error((error as Error).message);
    return false;
  } finally {
    store.setAIModelSaving(false);
  }
}
type Option = {
  id: string;
  name: string;
  disabled?: boolean;
  harness?: string;
};
function Picker({
  label,
  value,
  options,
  disabled,
  onChange,
}: {
  label: string;
  value: string;
  options: Option[];
  disabled?: boolean;
  onChange: (id: string) => void;
}) {
  const selected = options.find((o) => o.id === value);
  return (
    <Select
      value={value}
      disabled={disabled}
      onValueChange={(v) => {
        if (v !== null) onChange(v);
      }}
    >
      <SelectTrigger
        aria-label={label}
        size="sm"
        className="min-w-0 max-w-full"
      >
        <SelectValue className="min-w-0">
          {selected?.harness && <HarnessIcon id={selected.harness} />}
          <span className="truncate">
            {selected?.name || value || "请选择"}
          </span>
        </SelectValue>
      </SelectTrigger>
      <SelectContent
        className="w-max min-w-(--anchor-width) max-w-[min(90vw,28rem)] [&_[data-slot=select-item]>span]:min-w-0 [&_[data-slot=select-item]>span]:shrink"
        align="start"
        alignItemWithTrigger={false}
      >
        {options.map((o) => (
          <SelectItem
            key={o.id}
            value={o.id}
            label={o.name}
            disabled={o.disabled}
          >
            {o.harness && <HarnessIcon id={o.harness} />}
            <span className="truncate" title={o.id || o.name}>
              {o.name}
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
export function ModelSelector({
  task = "chat",
  providers,
  disabled,
  onSettings,
  revision = 0,
}: {
  task?: ModelTask;
  providers?: Provider[];
  disabled?: boolean;
  onSettings?: () => void;
  revision?: number;
}) {
  const config = useReaderStore((s) => s.aiConfig);
  const saving = useReaderStore((s) => s.aiModelSaving);
  const translation = task === "translation";
  const selected = (c: AIConfig) =>
    translation ? c.translationProvider || c.primary : c.primary;
  const provider = config ? selected(config) : "";
  const modelsKey = translation ? "translationModels" : "models";
  const effortsKey = translation ? "translationEfforts" : "efforts";
  const label = translation ? "翻译" : "问答";
  const [models, setModels] = useState<AgentModel[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    setModels([]);
    setError("");
    if (provider)
      void api
        .agentModels(provider, controller.signal)
        .then((list) => {
          if (!controller.signal.aborted) setModels(list);
        })
        .catch((e) => {
          if (!controller.signal.aborted) setError(e.message);
        });
    return () => controller.abort();
  }, [provider, revision]);
  if (!config || (!providers && !provider))
    return (
      <Button variant="ghost" size="sm" onClick={onSettings}>
        选择助手
      </Button>
    );
  const model = config[modelsKey]?.[provider] ?? "";
  const efforts = models.find((m) => m.id === model)?.supportedEfforts ?? [];
  const effort = config[effortsKey]?.[provider]?.[model] ?? "";
  const locked = disabled || saving;
  function update(field: "model" | "effort", value: string) {
    void saveConfig((c) => {
      if (
        selected(c) !== provider ||
        (c[modelsKey]?.[provider] ?? "") !== model
      )
        throw new Error("模型选择已更改，请重新选择");
      if (field === "model")
        return { ...c, [modelsKey]: { ...c[modelsKey], [provider]: value } };
      return {
        ...c,
        [effortsKey]: {
          ...c[effortsKey],
          [provider]: { ...c[effortsKey]?.[provider], [model]: value },
        },
      };
    });
  }
  const choices = models.some((m) => !m.id)
    ? models
    : [{ id: "", name: "CLI 默认" }, ...models];
  return (
    <div
      className={
        providers ? "task-model-row" : "flex min-w-0 items-center gap-1"
      }
    >
      {providers && (
        <>
          <span className="text-sm">{label}</span>
          <Picker
            label={label + "助手"}
            disabled={locked}
            value={translation ? (config.translationProvider ?? "") : provider}
            options={[
              ...(translation
                ? [{ id: "", name: "跟随问答", harness: config.primary }]
                : []),
              ...providers.map((p) => ({
                ...p,
                harness: p.id,
                disabled: !p.available,
              })),
            ]}
            onChange={(id) =>
              void saveConfig((c) => ({
                ...c,
                [translation ? "translationProvider" : "primary"]: id,
              }))
            }
          />
        </>
      )}
      {provider && (
        <Picker
          label={label + "模型"}
          value={model}
          disabled={locked || !models.length}
          options={
            providers
              ? choices
              : choices.map((m) => ({ ...m, harness: provider }))
          }
          onChange={(v) => update("model", v)}
        />
      )}
      {efforts.length > 0 && (
        <Picker
          label={label + "思考强度"}
          disabled={locked}
          value={effort}
          options={[
            { id: "", name: "默认强度" },
            ...efforts.map((id) => ({ id, name: id })),
          ]}
          onChange={(v) => update("effort", v)}
        />
      )}
      {error && (
        <span role="alert" className="col-span-full text-xs text-destructive">
          {error}
        </span>
      )}
    </div>
  );
}
