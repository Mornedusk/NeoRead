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
      data-tour="agent-card"
      data-agent={p.id}
      data-status={p.available ? "ready" : "missing"}
      className="flex items-center gap-3 py-3"
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 text-sm font-medium">
          {p.name}
          <Badge variant={p.available ? "secondary" : "outline"}>
            {p.available ? "已安装" : "未安装"}
          </Badge>
        </div>
        <div
          className="mt-1 truncate text-xs text-muted-foreground"
          title={p.binary || p.detail}
        >
          {p.binary || p.detail}
        </div>
        {result && (
          <div className="mt-1 break-words text-xs" role="status">
            {result}
          </div>
        )}
      </div>
      <Button
        size="sm"
        variant="outline"
        aria-label={"测试 " + p.name}
        disabled={!p.available || testing}
        onClick={test}
      >
        {testing ? "测试中…" : "测试"}
      </Button>
    </li>
  );
}
export function AgentDeck({ providers }: { providers: Provider[] }) {
  return (
    <ul className="divide-y">
      {providers.map((p) => (
        <HarnessRow key={p.id + p.binary} provider={p} />
      ))}
    </ul>
  );
}
