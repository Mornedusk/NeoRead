import { writeProcessing, useTaskCenter } from "../processing-center";
import { useEffect, useRef, useState } from "react";
import { Languages, Pause, RotateCcw } from "lucide-react";
import type { Processing } from "@neoread/core";
import { api, type ChapterTranslationStatus } from "@neoread/api";
import { Button } from "@neoread/ui/components/button";
import { toast } from "sonner";
import { queueStage } from "../processing-telemetry";
import { chapterPhase } from "./chapterTranslation";
import {
  AlertDialog,
  AlertDialogTrigger,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
} from "@neoread/ui/components/alert-dialog";

/**
 * Book translation controls bound to the reader's current chapter: translate,
 * pause, continue, or a completion check naming the chapter.
 */
export function BookChapterControls({
  documentId,
  processing,
  status,
  stale = false,
  onRequest,
  onChange,
}: {
  documentId: string;
  processing?: Processing;
  /** Counts of the current chapter; undefined while it is resolved. */
  status?: ChapterTranslationStatus;
  /** The counts belong to an earlier anchor and are being refetched. */
  stale?: boolean;
  /** Queues unfinished paragraphs, or explicitly retranslates the chapter. */
  onRequest: (retranslate?: boolean) => Promise<void>;
  /** Called after an action so the chapter counts are refetched. */
  onChange: () => void;
}) {
  const [saved, setSaved] = useState<Processing>();
  const busy = useTaskCenter((s) => s.locks.has(documentId) || !!s.error);
  const [confirming, setConfirming] = useState(false);
  const serial = useRef(0);
  useEffect(() => {
    setSaved(undefined);

    setConfirming(false);
    return () => {
      serial.current++;
    };
  }, [documentId]);
  const job =
    saved &&
    (!processing ||
      Date.parse(saved.updatedAt) > Date.parse(processing.updatedAt))
      ? saved
      : processing;
  const stage = queueStage(job);
  const paused = job?.paused?.[stage] || job?.status === "paused";
  const phase = status ? chapterPhase(status, !paused) : undefined;
  useEffect(() => setConfirming(false), [status?.key]);
  const act = async (run: () => Promise<Processing>) => {
    const operation = ++serial.current;

    try {
      const next = await writeProcessing(documentId, run);
      if (operation === serial.current) setSaved(next);
    } catch (e) {
      if (operation === serial.current) toast.error((e as Error).message);
    } finally {
      onChange();
    }
  };
  if (phase === "complete") {
    return (
      <div className="assistance-controls">
        <AlertDialog open={confirming} onOpenChange={setConfirming}>
          <AlertDialogTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                disabled={busy || stale}
                title="重新翻译本章"
                aria-label="重新翻译本章"
              />
            }
          >
            <RotateCcw aria-hidden="true" />
          </AlertDialogTrigger>
          <AlertDialogContent showCloseButton={!busy}>
            <AlertDialogHeader>
              <AlertDialogTitle>重新翻译本章？</AlertDialogTitle>
              <AlertDialogDescription>
                会用当前模型重新翻译本章，完成前旧译文照常显示。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter variant="action">
              <Button
                disabled={busy || stale}
                onClick={() =>
                  void act(async () => {
                    await onRequest(true);
                    setConfirming(false);
                    return api.assistance(documentId);
                  })
                }
              >
                {busy ? "正在开始…" : "开始重新翻译"}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    );
  }
  // Saved scopes without a kind predate chapter scopes.
  const paragraphTask =
    !!job?.translationBlocks?.length && job.translationScopeKind !== "chapter";
  const action = paragraphTask && phase ? "untranslated" : phase;
  const working = action === "translating";
  const control = working
    ? "pause"
    : action === "paused"
      ? "resume"
      : undefined;
  return (
    <div className="assistance-controls">
      <Button
        variant="ghost"
        size="sm"
        disabled={busy || stale || !phase}
        title={control ? undefined : "翻译本章未译内容"}
        onClick={() =>
          void act(async () => {
            if (control)
              return api.controlProcessing(documentId, stage, control);
            await onRequest();
            return api.assistance(documentId);
          })
        }
      >
        {working ? <Pause /> : <Languages />}
        {control
          ? (working ? "暂停" : "继续") + (stage === "layout" ? "解析" : "翻译")
          : "翻译本章"}
      </Button>
    </div>
  );
}
