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
import { useReaderStore, changeCatalog, translationAssistant } from "./store";

export async function saveConfig(change: (latest: AIConfig) => AIConfig) {
  const store = useReaderStore.getState();
  if (!store.aiConfig || store.aiModelSaving) return false;
  try {
    const config = change(store.aiConfig);
    await changeCatalog((revision) => api.saveAIConfig(config, revision));
    return true;
  } catch (error) {
    toast.error((error as Error).message);
    return false;
  }
}
export function providerOptions(providers: Provider[]) {
  return providers.map((p) => {
    const same = providers.filter((other) => other.name === p.name);
    const parent = (item: Provider) => item.binary.split(/[\\/]/).at(-2);
    const folder = parent(p);
    const suffix =
      folder && same.filter((other) => parent(other) === folder).length === 1
        ? folder
        : String(same.indexOf(p) + 1);
    return {
      id: p.id,
      harness: p.kind,
      disabled: !p.available,
      name: same.length === 1 ? p.name : p.name + " · " + suffix,
      title: p.binary,
    };
  });
}
type Option = {
  title?: string;
  id: string;
  name: string;
  disabled?: boolean;
  harness?: string;
};
export function Picker({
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
          {selected?.harness && <HarnessIcon kind={selected.harness} />}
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
            {o.harness && <HarnessIcon kind={o.harness} />}
            <span className="truncate" title={o.title || o.name}>
              {o.name}
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
// One lookup per live binding. The last picker to detach cancels the request.
const lookups = new Map<
  string,
  {
    controller: AbortController;
    readers: number;
    models: Promise<AgentModel[]>;
  }
>();
function subscribeModels(
  provider: string,
  version: string,
  refresh: number,
  show: (models: AgentModel[]) => void,
  fail: (error: string) => void,
) {
  const key = JSON.stringify([provider, version, refresh]);
  let lookup = lookups.get(key);
  if (!lookup) {
    const controller = new AbortController();
    lookup = {
      controller,
      readers: 0,
      models: api.agentModels(provider, controller.signal, version),
    };
    lookups.set(key, lookup);
  }
  lookup.readers++;
  let active = true;
  void lookup.models.then(
    (models) => {
      if (active) show(models);
    },
    (error) => {
      if (active) fail(error.message);
    },
  );
  return () => {
    active = false;
    if (--lookup.readers === 0) {
      lookup.controller.abort();
      lookups.delete(key);
    }
  };
}
export function ModelSelector({
  task = "chat",
  providers,
  disabled,
  onSettings,
}: {
  task?: ModelTask;
  providers?: Provider[];
  disabled?: boolean;
  onSettings?: () => void;
}) {
  const config = useReaderStore((s) => s.aiConfig);
  const saving = useReaderStore((s) => s.aiModelSaving);
  const translation = task === "translation";
  const selected = (c: AIConfig) =>
    translation ? translationAssistant(c) : c.primary;
  const provider = config ? selected(config) : "";
  const list = useReaderStore((s) => s.providers);
  const revision = useReaderStore((s) => s.modelRefresh);
  const current = list.find((p) => p.id === provider);
  const primary = list.find((p) => p.id === config?.primary);
  const modelsKey = translation ? "translationModels" : "models";
  const effortsKey = translation ? "translationEfforts" : "efforts";
  const label = translation ? "翻译" : "问答";
  const [models, setModels] = useState<AgentModel[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    setModels([]);
    setError("");
    if (provider && current?.available)
      return subscribeModels(
        provider,
        current.bindingVersion,
        revision,
        setModels,
        setError,
      );
  }, [provider, current?.bindingVersion, current?.available, revision]);
  if (!config || (!providers && !current?.available))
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
            value={
              translation
                ? config.translationPaused
                  ? "paused"
                  : (config.translationProvider ?? "")
                : provider
            }
            options={[
              ...(translation
                ? [
                    {
                      id: "",
                      name: primary ? "跟随问答 · " + primary.name : "跟随问答",
                      harness: primary?.kind,
                    },
                    { id: "paused", name: "暂停翻译" },
                  ]
                : []),
              ...providerOptions(providers),
            ]}
            onChange={(id) =>
              void saveConfig((c) => ({
                ...c,
                ...(translation
                  ? {
                      translationProvider: id === "paused" ? "" : id,
                      translationPaused: id === "paused",
                    }
                  : { primary: id }),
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
              : choices.map((m) => ({ ...m, harness: current?.kind }))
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
