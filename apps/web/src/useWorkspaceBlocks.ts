import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "@neoread/api";
import type { PDFBlock, Processing } from "@neoread/core";
import { toast } from "sonner";

export function useWorkspaceBlocks(
  id: string,
  active: boolean,
  processing?: Processing,
) {
  const [blocks, setBlocks] = useState<PDFBlock[]>([]);
  // A new revision stays dirty until its request successfully completes.
  const revision = useMemo(
    () => ({
      id,
      phase: processing?.phase,
      status: processing?.status,
      layout: processing?.layoutRevision,
      pages: processing?.bookLayout?.pagesDone,
    }),
    [
      id,
      processing?.phase,
      processing?.status,
      processing?.layoutRevision,
      processing?.bookLayout?.pagesDone,
    ],
  );
  const loaded = useRef<typeof revision | null>(null);
  useEffect(() => {
    if (!active || revision.phase === "learning" || loaded.current === revision)
      return;
    const controller = new AbortController();
    const { signal } = controller;
    void api
      .blocks(revision.id, signal)
      .then((value) => {
        if (signal.aborted) return;
        loaded.current = revision;
        setBlocks(value);
      })
      .catch((e) => {
        if (!signal.aborted) toast.error(e.message);
      });
    return () => controller.abort();
  }, [active, revision]);
  return blocks;
}
