import { CircleAlert, CircleCheck, Info } from "lucide-react";
import { tone } from "./tone";
import { HarnessIcon } from "./HarnessIcon";
import { Spinner } from "@neoread/ui/components/spinner";
import { useState } from "react";
import { api } from "@neoread/api";
import type { Provider } from "@neoread/core";
import { Button } from "@neoread/ui/components/button";
import { Badge } from "@neoread/ui/components/badge";

const outcomes = {
  success: { icon: CircleCheck, tone: "positive" },
  reply: { icon: Info, tone: "discovery" },
  error: { icon: CircleAlert, tone: "critical" },
} as const;

function HarnessRow({ provider: p }: { provider: Provider }) {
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
      const reply = await api.testAI(p.id);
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
    <li data-agent={p.id} className="flex items-center gap-3 px-3 py-2.5">
      <HarnessIcon id={p.id} className="size-5" framed />
      <div className="min-w-0 flex-1">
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
            {p.available ? "已安装" : "未安装"}
          </Badge>
        </div>
        <div
          className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground"
          title={p.binary || p.detail}
        >
          {p.binary || p.detail}
        </div>
        {result && outcome && (
          <div
            {...tone(outcome.tone)}
            className="tone-ink mt-1 flex items-start gap-1 text-xs wrap-anywhere"
            role="status"
          >
            <outcome.icon aria-hidden className="mt-0.5 size-3 shrink-0" />
            {result.text}
          </div>
        )}
      </div>
      <Button
        className="w-16 shrink-0"
        size="sm"
        variant="outline"
        aria-label={"测试 " + p.name}
        disabled={!p.available || testing}
        onClick={test}
      >
        {testing ? <Spinner aria-label="测试中" /> : "测试"}
      </Button>
    </li>
  );
}
export function AgentDeck({ providers }: { providers: Provider[] }) {
  return (
    <ul className="mt-2 divide-y rounded-xl border bg-muted/20 empty:hidden">
      {providers.map((p) => (
        <HarnessRow key={p.id + p.binary} provider={p} />
      ))}
    </ul>
  );
}
