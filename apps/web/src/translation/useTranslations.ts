import { useEffect, useMemo, useState } from "react";
import type { TranslationBlock } from "@neoread/core";
import { api } from "@neoread/api";

export class TranslationStore {
  translations: TranslationBlock[] = [];
  byId = new Map<string, TranslationBlock>();
  private slots = new Map<string, number>();
  counts: Record<string, number> = {};
  version = 0;
  changed: string[] = [];
  apply(rows: Iterable<TranslationBlock>) {
    this.changed = [];
    for (const row of rows) {
      const id = row.blockId;
      const previous = this.byId.get(id);
      if (previous === row) continue;
      if (previous && !--this.counts[previous.status])
        delete this.counts[previous.status];
      this.counts[row.status] = (this.counts[row.status] ?? 0) + 1;
      const i = this.slots.get(id) ?? this.translations.length;
      this.slots.set(id, i);
      this.translations[i] = row;
      this.byId.set(id, row);
      this.changed.push(id);
    }
    this.version++;
  }
}
/**
 * A new `layoutRevision` replaces the source, and block IDs may be reused for
 * other text, so its old translations are dropped before the new snapshot.
 */
export function useTranslations(
  documentId: string,
  active = true,
  layoutRevision = "",
) {
  const [error, setError] = useState("");
  const source = documentId + "\0" + layoutRevision;
  const initial = useMemo(() => new TranslationStore(), [source]);
  const [snapshot, setSnapshot] = useState({
    initial,
    store: initial,
    version: 0,
  });
  const store = snapshot.initial === initial ? snapshot.store : initial;
  useEffect(() => {
    let current = store;
    let frame = 0;
    const pending = new Map<string, TranslationBlock>();
    const publish = () => {
      frame = 0;
      if (pending.size) current.apply(pending.values());
      pending.clear();
      setSnapshot({ initial, store: current, version: current.version });
    };
    setError("");
    if (!active) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retryDelay = 500;
    const subscribe = async () => {
      try {
        await api.translationStream(documentId, controller.signal, (event) => {
          if (controller.signal.aborted) return;
          retryDelay = 500;
          setError("");
          if (event.event === "snapshot") {
            pending.clear();
            cancelAnimationFrame(frame);
            current = new TranslationStore();
            current.apply(event.data);
            publish();
          } else {
            pending.set(event.data.blockId, event.data);
            if (!frame) frame = requestAnimationFrame(publish);
          }
        });
      } catch (e) {
        if (!controller.signal.aborted) setError((e as Error).message);
      } finally {
        if (!controller.signal.aborted) {
          timer = setTimeout(() => void subscribe(), retryDelay);
          retryDelay = Math.min(retryDelay * 2, 5000);
        }
      }
    };
    void subscribe();
    return () => {
      controller.abort();
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [documentId, source, active]);
  return { store, translations: store.translations, error };
}
