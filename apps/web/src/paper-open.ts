import { api } from "@neoread/api";
import type {
  Document,
  Processing,
  NeoReadLinkTarget,
  DocumentLocation,
} from "@neoread/core";
export type ReaderLinkTarget = NeoReadLinkTarget & {
  location?: DocumentLocation;
};
export type OpenResult = {
  status: "opened" | "blocked" | "missing" | "superseded";
  opened: string[];
  skipped: string[];
};
export type OpenBatch = (docs: Document[]) => Promise<OpenResult>;
type Request = {
  ids: string[];
  target?: ReaderLinkTarget;
  policy: "single" | "batch" | "wait";
  onWaiting?: () => void;
};
let revision = 0;
export function beginNavigation() {
  const intent = ++revision;
  return () => revision === intent;
}
export function readable(doc: Document, job?: Processing) {
  return (
    doc.byChapter || (!!job && job.phase !== "learning" && !job.incomplete)
  );
}

export function createPaperOpener(library: {
  documents: () => Document[];
  refresh: (current: () => boolean) => Promise<void>;
  commit: (documents: Document[], target?: ReaderLinkTarget) => void;
}) {
  return async (
    { ids, target, policy, onWaiting }: Request,
    current = beginNavigation(),
  ): Promise<OpenResult> => {
    const superseded: OpenResult = {
      status: "superseded",
      opened: [],
      skipped: [],
    };
    const requested = [...new Set(ids)];
    const lookup = () => {
      const byId = new Map(library.documents().map((doc) => [doc.id, doc]));
      return requested.flatMap((id) => byId.get(id) ?? []);
    };
    let waiting = false;
    try {
      if (!current()) return superseded;
      if (target && !lookup().length) await library.refresh(current);
      while (current()) {
        let docs = lookup();
        if (!docs.length)
          return { status: "missing", opened: [], skipped: requested };
        const jobs = new Map<string, Processing>();
        if (docs.some((doc) => !doc.byChapter)) {
          const snapshot = await api.processing();
          if (!current()) return superseded;
          docs = lookup();
          if (!docs.length)
            return { status: "missing", opened: [], skipped: requested };
          for (const job of snapshot) jobs.set(job.documentId, job);
        }
        const ready = docs.filter((doc) => readable(doc, jobs.get(doc.id)));
        const opened = ready.map((doc) => doc.id);
        const approved = new Set(opened);
        const skipped = requested.filter((id) => !approved.has(id));
        if (ready.length || policy === "batch") {
          if (ready.length) library.commit(ready, target);
          return {
            status: ready.length ? "opened" : "blocked",
            opened,
            skipped,
          };
        }
        if (policy !== "wait") throw new Error("论文飞速解析中，请稍等");
        const job = jobs.get(docs[0].id);
        if (!job) throw new Error("找不到论文解析任务，请在文献库中重新解析");
        if (job.incomplete && job.phase !== "learning")
          throw new Error(
            job.warning || job.detail || "论文正文不完整，无法打开",
          );
        if (!["queued", "running"].includes(job.status))
          throw new Error(job.detail || "论文解析没有完成，无法打开");
        if (!waiting) onWaiting?.();
        waiting = true;
        await new Promise((resolve) => setTimeout(resolve, 1200));
      }
      return superseded;
    } catch (error) {
      if (!current()) return superseded;
      throw error;
    }
  };
}
