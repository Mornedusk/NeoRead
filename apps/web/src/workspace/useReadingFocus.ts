import { useEffect, useRef, type RefObject } from "react";
import { api } from "@neoread/api";
import type { PDFLocation } from "@neoread/core";

export function useReadingFocus(
  documentId: string,
  progress: RefObject<PDFLocation | undefined>,
) {
  const onPage = useRef<(page: number) => void>(undefined);
  useEffect(() => {
    if (!documentId) return;
    const sessionId = crypto.randomUUID();
    let seq = 0;
    let page = progress.current?.page ?? 1;
    let sent = page;
    let timer: ReturnType<typeof setTimeout>;
    const send = async (current: number) => {
      try {
        await api.setReadingFocus({
          documentId: current ? documentId : "",
          page: current,
          sessionId,
          seq: ++seq,
        });
      } catch {
        // Scheduling hints expire independently of saved reading progress.
      }
    };
    void send(page);
    const lease = setInterval(() => void send(sent), 30_000);
    onPage.current = (next) => {
      if (next === page) return;
      page = next;
      clearTimeout(timer);
      if (page !== sent)
        timer = setTimeout(() => {
          sent = page;
          void send(sent);
        }, 100);
    };
    return () => {
      onPage.current = undefined;
      clearTimeout(timer);
      clearInterval(lease);
      void send(0);
    };
  }, [documentId, progress]);
  return (page: number) => onPage.current?.(page);
}
