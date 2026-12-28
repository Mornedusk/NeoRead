import { useEffect, useRef, type RefObject } from "react";
import { api } from "@neoread/api";
import type { PDFLocation } from "@neoread/core";

// All mounted PDF tabs share one activation order. Seed it from epoch time
// so a renderer reload can supersede the server's previous watermark.
let lastActivation = 0;
function nextActivation() {
  lastActivation = Math.max(lastActivation + 1, Date.now() * 1000);
  return lastActivation;
}

export function useReadingFocus(
  documentId: string,
  progress: RefObject<PDFLocation | undefined>,
) {
  const onPage = useRef<(page: number) => void>(undefined);
  useEffect(() => {
    if (!documentId) return;
    const sessionId = crypto.randomUUID();
    const generation = nextActivation();
    let seq = 0;
    let page = progress.current?.page ?? 1;
    let sent = page;
    let timer: ReturnType<typeof setTimeout>;
    const leaseIdentity = () => ({ sessionId, generation, seq: ++seq });
    const send = async (page?: number) => {
      try {
        const lease = leaseIdentity();
        if (page === undefined) await api.clearReadingFocus(lease);
        else await api.setReadingFocus({ ...lease, documentId, page });
      } catch {
        // The next renewal retries the latest page independently of progress.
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
      void send();
    };
  }, [documentId, progress]);
  return (page: number) => onPage.current?.(page);
}
