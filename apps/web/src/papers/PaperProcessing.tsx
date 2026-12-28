import { processingTone, tone } from "../tone";
import { useEffect, useRef, useState } from "react";
import { Languages, RefreshCw } from "lucide-react";
import { api } from "@neoread/api";
import type { Processing } from "@neoread/core";
import { Button } from "@neoread/ui/components/button";

import { Progress } from "@neoread/ui/components/progress";

import { conversionActive } from "../ProcessingStatus";

import { toast } from "sonner";

export function PaperProcessing({ job }: { job?: Processing }) {
  const [retrying, setRetrying] = useState(false);
  const retryLock = useRef(false);
  useEffect(() => {
    retryLock.current = false;
    setRetrying(false);
  }, [job?.updatedAt]);
  if (job && conversionActive(job)) {
    const total = job.conversionsTotal ?? 0,
      done = job.conversionsDone ?? 0;
    return (
      <span
        {...tone("agent")}
        className="paper-title-processing tabular-nums"
        role="status"
      >
        本地识别 {done}/{total}
        <Progress
          aria-label="本地识别进度"
          value={total ? (100 * done) / total : null}
          className="processing-progress"
        />
      </span>
    );
  }
  if (job?.manualTranslation && !job.enabled && job.phase === "translating") {
    return (
      <Button
        size="xs"
        variant="ghost"
        data-row-action
        disabled={retrying}
        onClick={async (event) => {
          event.stopPropagation();
          if (retryLock.current) return;
          retryLock.current = true;
          setRetrying(true);
          try {
            await api.setAssistance(job.documentId, "start");
          } catch (error) {
            retryLock.current = false;
            setRetrying(false);
            toast.error((error as Error).message);
          }
        }}
      >
        <Languages className="size-3" />
        翻译
      </Button>
    );
  }
  if (
    !job ||
    job.enabled === false ||
    job.status === "paused" ||
    job.phase === "ready" ||
    job.status === "complete"
  )
    return null;
  const parsing = job.phase === "learning";
  const status = parsing ? job.status : (job.translating?.status ?? job.status);
  const name = parsing ? "解析" : "翻译";
  const label =
    status === "queued"
      ? `等待${name}`
      : status === "waiting"
        ? "等待 AI 配置"
        : status === "failed"
          ? parsing
            ? "解析失败"
            : "翻译中断"
          : `${name}中`;
  const done = parsing ? job.pagesDone : job.translationsDone;
  const total = parsing ? job.pagesTotal : job.translationsTotal;
  const value =
    total > 0 ? Math.max(0, Math.min(100, (done / total) * 100)) : null;
  const retry = async () => {
    if (retryLock.current) return;
    retryLock.current = true;
    setRetrying(true);
    try {
      await api.process(job.documentId);
      // Keep disabled until polling receives the updated task.
    } catch (error) {
      retryLock.current = false;
      setRetrying(false);
      toast.error((error as Error).message);
    }
  };
  return (
    <span
      {...tone(processingTone(status))}
      className="paper-title-processing"
      role="status"
    >
      <span>{label}</span>
      <Progress
        aria-label={`${name}进度`}
        value={value}
        className="processing-progress"
      />
      {status === "failed" && (
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={`重试${name}`}
          data-row-action
          disabled={retrying}
          onClick={(event) => {
            event.stopPropagation();
            void retry();
          }}
        >
          <RefreshCw className="size-3" />
        </Button>
      )}
    </span>
  );
}
