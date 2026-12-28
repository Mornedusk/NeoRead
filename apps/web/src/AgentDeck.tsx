import {
  CircleAlert,
  CircleCheck,
  Info,
  Plus,
  RefreshCw,
  Pencil,
  Trash2,
} from "lucide-react";
import { tone } from "./tone";
import { HarnessIcon } from "./HarnessIcon";
import { Spinner } from "@neoread/ui/components/spinner";
import { toast } from "sonner";
import { HarnessDialog, tasksUsing, type HarnessAction } from "./HarnessDialog";
import { changeCatalog, useReaderStore } from "./store";
import { useState, useEffect } from "react";
import { api } from "@neoread/api";
import type { AIConfig, Provider } from "@neoread/core";
import { Button } from "@neoread/ui/components/button";
import { Badge } from "@neoread/ui/components/badge";

const outcomes = {
  success: { icon: CircleCheck, tone: "positive" },
  reply: { icon: Info, tone: "discovery" },
  error: { icon: CircleAlert, tone: "critical" },
} as const;

// Only the active task and its effective model settings invalidate a probe.
function probeKey(p: Provider, c: AIConfig) {
  const translation = p.id === c.translationProvider && p.id !== c.primary;
  const model = (translation ? c.translationModels : c.models)?.[p.id] ?? "";
  const effort = (translation ? c.translationEfforts : c.efforts)?.[p.id]?.[
    model
  ];
  return JSON.stringify([
    p.id,
    p.bindingVersion,
    p.available,
    translation,
    model,
    effort,
  ]);
}
function HarnessRow({
  provider: p,
  open,
}: {
  provider: Provider;
  open: (action: HarnessAction) => void;
}) {
  const config = useReaderStore((s) => s.aiConfig)!;
  const busy = useReaderStore((s) => s.aiModelSaving);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<{
    kind: keyof typeof outcomes;
    text: string;
  }>();
  const outcome = result && outcomes[result.kind];
  async function test() {
    setTesting(true);
    setResult(undefined);
    try {
      const reply = await api.testAI(p.id, p.bindingVersion);
      setResult(
        reply.text.trim().toUpperCase() === "OK"
          ? { kind: "success", text: "测试通过" }
          : { kind: "reply", text: "已收到回复：" + reply.text.slice(0, 100) },
      );
    } catch (error) {
      setResult({ kind: "error", text: (error as Error).message });
    } finally {
      setTesting(false);
    }
  }
  return (
    <li data-agent={p.id} className="flex items-center gap-1 px-3 py-2.5">
      <HarnessIcon kind={p.kind} className="size-5" framed />
      <div className="mx-2 min-w-0 flex-1">
        <div className="flex items-center gap-2 text-sm font-medium">
          <span className="truncate" title={p.name}>
            {p.name}
          </span>
          <Badge
            {...tone(p.available ? "positive" : "attention")}
            className="tone-soft h-4 gap-1 rounded-full px-1.5 text-[10px]"
            variant="secondary"
          >
            <span aria-hidden className="size-1.5 rounded-full bg-current" />
            {p.available
              ? "已安装"
              : p.statusCode === "unbound"
                ? "需重新定位"
                : "路径无效"}
          </Badge>
          <span className="harness-tasks shrink-0 text-xs text-muted-foreground">
            {tasksUsing(config, p).labels.join(" · ")}
          </span>
        </div>
        <div
          className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground select-text focus:whitespace-normal focus:wrap-anywhere"
          title={
            p.available
              ? p.binary
              : [p.binary, p.detail].filter(Boolean).join("\n")
          }
          tabIndex={0}
        >
          {p.binary || p.detail}
        </div>
        {result && outcome && (
          <div
            {...tone(outcome.tone)}
            className="tone-ink mt-1 flex items-start gap-1 text-xs min-w-0"
            role="status"
          >
            <outcome.icon aria-hidden className="mt-0.5 size-3 shrink-0" />
            <span
              tabIndex={0}
              className="truncate focus:whitespace-normal focus:wrap-anywhere"
              title={result.text}
            >
              {result.text}
            </span>
          </div>
        )}
      </div>
      <Button
        className="w-16 shrink-0"
        size="sm"
        variant="outline"
        aria-label={"测试 " + p.name}
        disabled={!p.available || testing || busy}
        onClick={test}
      >
        {testing ? <Spinner aria-label="测试中" /> : "测试"}
      </Button>
      <Button
        disabled={busy}
        variant="ghost"
        size="icon-sm"
        aria-label={"编辑 " + p.name}
        onClick={() => open({ type: "edit", entry: p })}
      >
        <Pencil />
      </Button>
      <Button
        disabled={busy}
        variant="ghost"
        size="icon-sm"
        aria-label={"删除 " + p.name}
        onClick={() => open({ type: "delete", entry: p })}
      >
        <Trash2 />
      </Button>
    </li>
  );
}

async function scan(manual: boolean) {
  try {
    const result = await changeCatalog(
      async () => api.scanProviders((await api.providerSnapshot()).revision),
      true,
    );
    if (manual)
      toast.success(
        result.addedIds?.length
          ? "已新增 " + result.addedIds.length + " 个助手"
          : "没有发现新的助手",
      );
  } catch (e) {
    toast.error((e as Error).message);
  }
}
export function AgentDeck({ open }: { open: boolean }) {
  const { providers, aiModelSaving, aiConfig } = useReaderStore();
  const [action, setAction] = useState<HarnessAction>();
  useEffect(() => {
    if (!open) {
      setAction(undefined);
      return;
    }
    let active = true;
    // A dialog mount may be replayed by React before its first paint.
    queueMicrotask(() => {
      if (active) void scan(false);
    });
    return () => {
      active = false;
    };
  }, [open]);
  return (
    <div id="settings-agent-connection">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="mr-auto text-sm font-medium">本机助手</h3>
        <Button
          variant="ghost"
          size="sm"
          disabled={aiModelSaving}
          onClick={() => void scan(true)}
        >
          <RefreshCw />
          扫描本机
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={aiModelSaving || !aiConfig}
          onClick={() => setAction({ type: "add" })}
        >
          <Plus />
          添加助手
        </Button>
      </div>
      <ul className="mt-2 divide-y rounded-xl border bg-muted/20 empty:hidden">
        {aiConfig &&
          providers.map((p) => (
            <HarnessRow
              key={probeKey(p, aiConfig)}
              provider={p}
              open={setAction}
            />
          ))}
      </ul>
      {aiConfig && !providers.length && !aiModelSaving && (
        <p className="mt-3 text-sm text-muted-foreground">
          未找到本机助手，可手动添加。
        </p>
      )}
      {action && (
        <HarnessDialog action={action} close={() => setAction(undefined)} />
      )}
    </div>
  );
}
