import { HarnessIcon } from "./HarnessIcon";
import { LoaderCircle } from "lucide-react";
import { useState } from "react";
import { api } from "@neoread/api";
import type { Provider } from "@neoread/core";
import { Button } from "@neoread/ui/components/button";
import { Badge } from "@neoread/ui/components/badge";

function HarnessRow({ provider: p }: { provider: Provider }) {
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState("");
  async function test() {
    setTesting(true);
    setResult("");
    try {
      const reply = await api.testAI(p.id);
      setResult(
        reply.text.trim().toUpperCase() === "OK"
          ? "测试通过"
          : "已收到回复：" + reply.text.slice(0, 100),
      );
    } catch (error) {
      setResult((error as Error).message);
    } finally {
      setTesting(false);
    }
  }
  return (
    <li
      data-agent={p.id}
      data-status={p.available ? "ready" : "missing"}
      className="flex items-center gap-3 px-3 py-2.5"
    >
      <div className="grid size-8 shrink-0 place-items-center rounded-lg border bg-background">
        <HarnessIcon id={p.id} className="size-5" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 text-sm font-medium">
          <span className="truncate" title={p.name}>
            {p.name}
          </span>
          <Badge
            className="h-4 rounded-full px-1.5 text-[10px] text-muted-foreground"
            variant={p.available ? "secondary" : "outline"}
          >
            {p.available ? "已安装" : "未安装"}
          </Badge>
        </div>
        <div
          className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground"
          title={p.binary || p.detail}
        >
          {p.binary || p.detail}
        </div>
        {result && (
          <div
            className="mt-1 text-xs wrap-anywhere text-muted-foreground"
            role="status"
          >
            {result}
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
        {testing ? (
          <LoaderCircle
            aria-label="测试中"
            className="motion-safe:animate-spin"
          />
        ) : (
          "测试"
        )}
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
