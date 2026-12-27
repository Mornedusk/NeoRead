import {
  exportOperation,
  exportFailure,
  exportFailureDetail,
} from "./translation/pdf-export-error";
import type { Document } from "@neoread/core";
import { api } from "@neoread/api";
import { saveExportBlob, exportCancelled, fileTitle } from "./download";
import { reportDiagnostic } from "./diagnostics";
export type PDFExportProgress = { phase: "preparing" | "saving" };
export type TranslatedPDFResult = { delivery: "download" | "print" };

export async function exportTranslatedPDF(
  doc: Document,
  signal: AbortSignal,
  onProgress: (progress: PDFExportProgress) => void,
): Promise<TranslatedPDFResult> {
  const started = performance.now();
  const requestId = crypto.randomUUID();
  let phase = "snapshot";
  const event = (result: string, detail = "") =>
    reportDiagnostic({
      level: result === "failed" ? "error" : "info",
      event: `pdf.translation_export.${result}`,
      requestId,
      durationMs: Math.round(performance.now() - started),
      detail: `phase=${phase}${detail ? ` ${detail}` : ""}`,
    });
  event("start");
  onProgress({ phase: "preparing" });
  try {
    signal.throwIfAborted();
    const [blob, engine] = await Promise.all([
      exportOperation("snapshot", () =>
        api.exportTranslation(doc.id, "markdown", signal, {
          annotations: true,
        }),
      ),
      exportOperation("module_load", () => import("./markdown-pdf")),
    ]);
    signal.throwIfAborted();
    phase = "layout";
    event("stage");
    const html = engine.markdownPrintHTML(
      await blob.text(),
      `${fileTitle(doc.title)}-译文`,
    );
    signal.throwIfAborted();
    phase = "saving";
    event("stage");
    onProgress({ phase: "saving" });
    const desktop = window.neoreadDesktop;
    if (!desktop?.markdownPDF) {
      await engine.printMarkdownInBrowser(
        html,
        signal,
        `${fileTitle(doc.title)}-译文`,
      );
      event("print_dialog_closed");
      return { delivery: "print" };
    }
    const cancel = () => {
      void desktop.cancelMarkdownPDF?.(requestId).catch(() => {});
    };
    signal.addEventListener("abort", cancel, { once: true });
    let bytes: Uint8Array;
    try {
      bytes = await desktop.markdownPDF(requestId, html);
    } finally {
      signal.removeEventListener("abort", cancel);
    }
    signal.throwIfAborted();
    phase = "download";
    await saveExportBlob(
      new Blob([new Uint8Array(bytes)], { type: "application/pdf" }),
      `${fileTitle(doc.title)}-译文.pdf`,
      signal,
    );
    event(
      window.neoreadDesktop?.saveExportFile ? "saved" : "download_requested",
    );
    return { delivery: "download" };
  } catch (error) {
    const cancelled = exportCancelled(error, signal);
    event(
      cancelled ? "cancelled" : "failed",
      cancelled
        ? "reasonCode=user_cancelled"
        : exportFailureDetail(
            exportFailure(
              error,
              phase === "download"
                ? "download"
                : phase === "layout"
                  ? "layout"
                  : phase === "saving"
                    ? "save"
                    : "unrecognized",
            ),
          ),
    );
    if (cancelled) throw new DOMException("已取消导出", "AbortError");
    throw error;
  }
}
