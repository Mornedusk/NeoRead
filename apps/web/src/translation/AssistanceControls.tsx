import { writeProcessing, useTaskCenter } from "../processing-center";
import { useEffect, useRef, useState } from "react";
import { FileSearch, Pause, RotateCcw, Languages } from "lucide-react";
import type { Document, Processing } from "@neoread/core";
import { api } from "@neoread/api";
import { Button } from "@neoread/ui/components/button";
import {
  AlertDialog,
  AlertDialogTrigger,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
} from "@neoread/ui/components/alert-dialog";
import { toast } from "sonner";
import { trackReparsePublication } from "../reparse-document";
import { pipeline, queueStage } from "../processing-telemetry";

/**
 * Papers translate the whole document with start, pause and resume. Books use
 * BookChapterControls, bound to the current chapter.
 */
export function AssistanceControls({
  document: doc,
  processing,
  showTranslation = true,
}: {
  document: Document;
  processing?: Processing;
  showTranslation?: boolean;
}) {
  const documentId = doc.id;
  const [saved, setSaved] = useState<Processing>();
  const busy = useTaskCenter((s) => s.locks.has(documentId) || !!s.error);
  const [confirming, setConfirming] = useState(false);
  const serial = useRef(0);
  const job =
    saved &&
    (!processing ||
      Date.parse(saved.updatedAt) > Date.parse(processing.updatedAt))
      ? saved
      : processing;
  useEffect(() => {
    let alive = true;
    setSaved(undefined);

    setConfirming(false);
    void api
      .assistance(documentId)
      .then((p) => {
        if (alive) setSaved(p);
      })
      .catch(() => {});
    return () => {
      alive = false;
      serial.current++;
    };
  }, [documentId]);
  const finished = job?.status === "complete";
  const stage = queueStage(job);
  const parsing = stage === "layout";
  if (!showTranslation && !parsing) return null;
  const command = job && pipeline(job).commands[stage];
  // The reader can also pause a translation awaiting assistant setup.
  const action = command === "settings" ? "pause" : (command ?? "start");
  const subject = parsing ? "解析" : job?.retranslating ? "重译" : "翻译";
  const actionLabel =
    action === "start"
      ? "翻译"
      : { pause: "暂停", resume: "继续", retry: "重试" }[action] + subject;
  const run = () =>
    writeProcessing(documentId, () =>
      action === "start"
        ? api.setAssistance(documentId, action)
        : api.controlProcessing(documentId, stage, action),
    );
  return (
    <div className="assistance-controls">
      {!finished && (
        <Button
          variant="ghost"
          size="sm"
          aria-label={actionLabel}
          disabled={busy || !job}
          title={job?.detail || actionLabel}
          onClick={async () => {
            const operation = ++serial.current;

            try {
              const next = await run();
              if (next && operation === serial.current) setSaved(next);
            } catch (e) {
              if (operation === serial.current)
                toast.error((e as Error).message);
            }
          }}
        >
          {parsing ? (
            <FileSearch />
          ) : action === "pause" ? (
            <Pause />
          ) : action === "retry" ? (
            <RotateCcw aria-hidden="true" />
          ) : (
            <Languages />
          )}
          {actionLabel}
        </Button>
      )}
      {finished && (
        <AlertDialog open={confirming} onOpenChange={setConfirming}>
          <AlertDialogTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                disabled={busy}
                title="重新识别并翻译"
                aria-label="重新识别并翻译"
              />
            }
          >
            <RotateCcw aria-hidden="true" />
          </AlertDialogTrigger>
          <AlertDialogContent showCloseButton={!busy}>
            <AlertDialogHeader>
              <AlertDialogTitle>重新识别并翻译全文？</AlertDialogTitle>
              <AlertDialogDescription>
                会重新识别全文并全部重译。完成前旧译文照常显示，不受自动翻译页数限制。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter variant="action">
              <Button
                disabled={busy}
                onClick={async () => {
                  const operation = ++serial.current;

                  try {
                    const next = await writeProcessing(documentId, async () => {
                      const started = await api.setAssistance(
                        documentId,
                        "retranslate",
                      );
                      trackReparsePublication(doc, started);
                      return started;
                    });
                    if (operation === serial.current) {
                      setConfirming(false);
                      setSaved(next);
                      toast.success("已开始重新识别并翻译全文");
                    }
                  } catch (e) {
                    if (operation === serial.current)
                      toast.error((e as Error).message);
                  }
                }}
              >
                {busy ? "正在开始…" : "开始重新识别并翻译"}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </div>
  );
}
