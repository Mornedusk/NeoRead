import { api } from "@neoread/api";
import type { JournalRankConfig } from "@neoread/core";
import { useEffect } from "react";
import { createStore, useStore } from "zustand";

export type RankSnapshot = JournalRankConfig & { resultRevision: number };
type State = {
  config: RankSnapshot | null;
  status: "idle" | "loading" | "ready" | "error" | "saving";
};
type Update = Parameters<typeof api.saveJournalRankConfig>[0];

export function createJournalRankResource() {
  const store = createStore<State>(() => ({ config: null, status: "idle" }));
  let revision = 0;
  function publish(
    { enabled, hasKey, filterMode, selected, available }: JournalRankConfig,
    keyChanged = false,
  ) {
    // Explicitly project the public fields. Never retain the write payload.
    const resultRevision =
      (store.getState().config?.resultRevision ?? 0) + Number(keyChanged);
    store.setState({
      status: "ready",
      config: {
        enabled,
        hasKey,
        filterMode,
        selected,
        available,
        resultRevision,
      },
    });
  }
  async function load() {
    const { status } = store.getState();
    if (status === "loading" || status === "saving" || status === "ready")
      return;
    const request = ++revision;
    store.setState({ status: "loading" });
    try {
      const config = await api.journalRankConfig();
      if (request === revision) publish(config);
    } catch {
      if (request === revision) store.setState({ status: "error" });
    }
  }
  async function save(update: Update) {
    if (store.getState().status === "saving")
      throw new Error("正在保存期刊指标设置");
    ++revision;
    store.setState({ status: "saving" });
    try {
      publish(
        await api.saveJournalRankConfig(update),
        update.key !== undefined,
      );
    } catch (error) {
      store.setState({ status: store.getState().config ? "ready" : "error" });
      throw error;
    }
  }
  return { store, load, save };
}
export const journalRankResource = createJournalRankResource();
export function useJournalRank() {
  const state = useStore(journalRankResource.store);
  useEffect(() => {
    if (journalRankResource.store.getState().status === "idle")
      void journalRankResource.load();
  }, []);
  return state;
}
