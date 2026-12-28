import { create } from "zustand";
import {
  defaultTheme,
  type Document,
  type ReaderTheme,
  type AIConfig,
  type AgentModel,
  type Provider,
  type ProviderSnapshot,
  type LibraryPreferences,
} from "@neoread/core";
import { api } from "@neoread/api";
import { readingSession } from "./reading-session";
import { forgetProgress } from "./progress";
import { trayTransition } from "./tray-transition";
import {
  beginNavigation,
  createPaperOpener,
  type ReaderLinkTarget,
  type OpenResult,
} from "./paper-open";
type ClosedTabGroup = {
  tabs: { id: string; index: number }[];
  activeId: string;
};
type ModelCatalog = {
  bindingVersion: string;
  models?: AgentModel[];
  error?: string;
  request?: AbortController;
};

function sessionPatch(
  theme: ReaderTheme,
  tabIds: string[],
  active: Document | null,
) {
  const saved = theme.readingSession;
  const activeId = active?.id ?? null;
  return {
    tabIds,
    active,
    theme:
      saved?.activeId === activeId &&
      Array.isArray(saved.documentIds) &&
      saved.documentIds.length === tabIds.length &&
      saved.documentIds.every((id, i) => id === tabIds[i])
        ? theme
        : { ...theme, readingSession: { documentIds: tabIds, activeId } },
  };
}
export const documentTabsShown = (state: {
  tabIds: string[];
  closedTabGroups: ClosedTabGroup[];
}) => state.tabIds.length > 0 || state.closedTabGroups.length > 0;
export const useReaderStore = create<{
  documents: Document[];
  active: Document | null;
  tabIds: string[];
  visitedTabs: string[];
  sessionReady: boolean;
  restoreSession: () => void;
  /** Atomic tab commit for documents approved by the opener. */
  openMany: (documents: Document[], target?: ReaderLinkTarget) => void;
  closeTab: (id: string) => void;
  /** Move a tab to `index` in the tab order. */
  moveTab: (id: string, index: number) => void;
  closeTabs: (ids: string[]) => void;
  reopenTabs: () => Document | null;
  closedTabGroups: ClosedTabGroup[];
  theme: ReaderTheme;
  aiConfig?: AIConfig;
  providers: Provider[];
  catalogRevision: number;
  modelCatalogs: ReadonlyMap<string, ModelCatalog>;
  catalogScan?: Promise<ProviderSnapshot>;
  aiModelSaving: boolean;
  libraryPreferences: LibraryPreferences;
  trash: Document[];
  setTrash: (trash: Document[]) => void;
  /** A neoread:// target waiting for its document to open. */
  linkTarget: ReaderLinkTarget | null;
  setLinkTarget: (target: ReaderLinkTarget | null) => void;
  setLibraryPreferences: (preferences: LibraryPreferences) => void;
  setDocuments: (documents: Document[]) => void;
  open: (active: Document | null) => void;
  setTheme: (patch: Partial<ReaderTheme>) => void;
}>((set, get) => ({
  documents: [],
  active: null,
  tabIds: [],
  visitedTabs: [],
  sessionReady: false,
  closedTabGroups: [],
  restoreSession: () =>
    set((state) => {
      if (state.sessionReady) return state;
      const session = readingSession(
        state.theme.readingSession,
        state.documents,
      );
      const active =
        state.documents.find((d) => d.id === session.activeId) ?? null;
      return {
        ...sessionPatch(state.theme, session.documentIds, active),
        visitedTabs: active ? [active.id] : [],
        sessionReady: true,
      };
    }),
  openMany: (documents, target) => {
    set((state) => {
      if (!documents.length) return state;
      const active = documents[0];
      return {
        linkTarget: target ?? null,
        ...sessionPatch(
          state.theme,
          [...new Set([...state.tabIds, ...documents.map((d) => d.id)])],
          active,
        ),
        visitedTabs: [...new Set([...state.visitedTabs, active.id])],
        sessionReady: true,
      };
    });
  },
  closeTab: (id) => get().closeTabs([id]),
  moveTab: (id, index) =>
    set((state) => {
      const from = state.tabIds.indexOf(id);
      const to = Math.max(0, Math.min(index, state.tabIds.length - 1));
      if (from < 0 || from === to) return state;
      const ids = state.tabIds.filter((tab) => tab !== id);
      ids.splice(to, 0, id);
      return sessionPatch(state.theme, ids, state.active);
    }),
  closeTabs: (requested) => {
    const before = get();
    if (before.active && requested.includes(before.active.id))
      beginNavigation();
    const apply = () =>
      set((state) => {
        const removing = new Set(requested);
        const closed = state.tabIds.flatMap((id, index) =>
          removing.has(id) ? [{ id, index }] : [],
        );
        if (!closed.length) return state;
        const ids = state.tabIds.filter((id) => !removing.has(id));
        const activeRemoved = state.active && removing.has(state.active.id);
        const index = state.tabIds.indexOf(state.active?.id ?? "");
        const neighbor =
          state.tabIds.slice(index + 1).find((id) => !removing.has(id)) ??
          state.tabIds
            .slice(0, index)
            .reverse()
            .find((id) => !removing.has(id));
        const active = activeRemoved
          ? (state.documents.find((doc) => doc.id === neighbor) ?? null)
          : state.active;
        return {
          ...sessionPatch(state.theme, ids, active),
          linkTarget: activeRemoved ? null : state.linkTarget,
          visitedTabs: [
            ...new Set([
              ...state.visitedTabs.filter((id) => !removing.has(id)),
              ...(active ? [active.id] : []),
            ]),
          ],
          closedTabGroups: [
            ...state.closedTabGroups,
            {
              tabs: closed,
              activeId: activeRemoved
                ? state.active!.id
                : closed[closed.length - 1].id,
            },
          ].slice(-20),
        };
      });
    // Closing every tab from the reader returns to the library.
    if (
      before.active &&
      requested.includes(before.active.id) &&
      before.tabIds.every((id) => requested.includes(id))
    )
      trayTransition(apply);
    else apply();
  },
  reopenTabs: () => {
    beginNavigation();
    let opened: Document | null = null;
    set((state) => {
      const groups = [...state.closedTabGroups];
      while (groups.length) {
        const group = groups.pop()!;
        const restored = group.tabs.filter(
          (tab) =>
            !state.tabIds.includes(tab.id) &&
            state.documents.some((doc) => doc.id === tab.id),
        );
        if (!restored.length) continue;
        const ids = [...state.tabIds];
        for (const tab of restored)
          ids.splice(Math.min(tab.index, ids.length), 0, tab.id);
        const selected = restored.some((tab) => tab.id === group.activeId)
          ? group.activeId
          : restored[restored.length - 1].id;
        opened = state.documents.find((doc) => doc.id === selected)!;
        return {
          ...sessionPatch(state.theme, ids, opened),
          linkTarget: null,
          visitedTabs: [...new Set([...state.visitedTabs, selected])],
          closedTabGroups: groups,
        };
      }
      return { closedTabGroups: groups };
    });
    return opened;
  },
  theme: defaultTheme,
  aiModelSaving: false,
  providers: [],
  catalogRevision: 0,
  modelCatalogs: new Map(),
  libraryPreferences: {},
  trash: [],
  setTrash: (trash) => set({ trash }),
  linkTarget: null,
  setLinkTarget: (linkTarget) => set({ linkTarget }),
  setLibraryPreferences: (libraryPreferences) => set({ libraryPreferences }),
  setDocuments: (documents) =>
    set((state) => {
      if (!state.sessionReady)
        return {
          documents,
          active: documents.find((d) => d.id === state.active?.id) ?? null,
        };
      const available = new Set(documents.map((d) => d.id));
      const ids = state.tabIds.filter((id) => available.has(id));
      const activeId =
        state.active &&
        (available.has(state.active.id)
          ? state.active.id
          : ids[
              Math.min(state.tabIds.indexOf(state.active.id), ids.length - 1)
            ]);
      const active = documents.find((d) => d.id === activeId) ?? null;
      return {
        documents,
        linkTarget:
          state.linkTarget && available.has(state.linkTarget.id)
            ? state.linkTarget
            : null,
        closedTabGroups: state.closedTabGroups.flatMap((group) => {
          const tabs = group.tabs.filter((tab) => available.has(tab.id));
          return tabs.length ? [{ ...group, tabs }] : [];
        }),
        ...sessionPatch(state.theme, ids, active),
        visitedTabs: [
          ...new Set([
            ...state.visitedTabs.filter((id) => available.has(id)),
            ...(active ? [active.id] : []),
          ]),
        ],
      };
    }),
  open: (active) => {
    beginNavigation();
    set((state) => ({
      linkTarget: null,
      ...sessionPatch(
        state.theme,
        active ? [...new Set([...state.tabIds, active.id])] : state.tabIds,
        active,
      ),
      visitedTabs: active
        ? [...new Set([...state.visitedTabs, active.id])]
        : state.visitedTabs,
      sessionReady: true,
    }));
  },
  setTheme: (patch) =>
    set((state) => ({ theme: { ...state.theme, ...patch } })),
}));
let libraryRevision = 0;
export function forgetLibraryDocuments(ids: string[]) {
  ++libraryRevision;
  forgetProgress(ids);
  const state = useReaderStore.getState();
  state.setDocuments(state.documents.filter((d) => !ids.includes(d.id)));
}
export async function refreshLibrary() {
  return refreshDocuments(() => true);
}
async function refreshDocuments(current: () => boolean) {
  const revision = ++libraryRevision;
  const documents = await api.documents();
  if (revision === libraryRevision && current())
    useReaderStore.getState().setDocuments(documents);
}
// Model lists belong to a particular executable binding, shared by both tasks
// and the sidebar. A scan can supersede an in-flight request for that binding.
async function loadModels(id: string, entry: ModelCatalog) {
  const { bindingVersion, request } = entry;
  let result: ModelCatalog;
  try {
    const models = await api.agentModels(id, request?.signal, bindingVersion);
    result = { bindingVersion, models };
  } catch (error) {
    result = {
      bindingVersion,
      models: entry.models,
      error: (error as Error).message,
    };
  }
  useReaderStore.setState((state) =>
    state.modelCatalogs.get(id) === entry
      ? { modelCatalogs: new Map(state.modelCatalogs).set(id, result) }
      : state,
  );
}

type ScanReason = "open" | "manual";
function publishCatalog(
  { config, providers, revision }: ProviderSnapshot,
  scan?: ScanReason,
) {
  const current = useReaderStore.getState();
  if (revision < current.catalogRevision) return;
  const selected = new Set([config.primary, translationAssistant(config)]);
  const modelCatalogs = new Map<string, ModelCatalog>();
  for (const { id, bindingVersion, available } of providers) {
    if (!available) continue;
    const cached = current.modelCatalogs.get(id);
    const entry =
      cached?.bindingVersion === bindingVersion ? cached : undefined;
    // Opening settings can join the startup lookup. An explicit rescan
    // always asks the CLI again, even when the binding is unchanged.
    const refresh = scan === "manual" || (scan === "open" && !entry?.request);
    if (
      selected.has(id) &&
      (!entry || refresh || revision !== current.catalogRevision)
    ) {
      modelCatalogs.set(id, {
        bindingVersion,
        models: entry?.models,
        request: new AbortController(),
      });
    } else if (entry) modelCatalogs.set(id, entry);
  }
  useReaderStore.setState({
    aiConfig: config,
    providers,
    catalogRevision: revision,
    modelCatalogs,
  });
  for (const [id, old] of current.modelCatalogs)
    if (modelCatalogs.get(id) !== old) old.request?.abort();
  for (const [id, entry] of modelCatalogs)
    if (entry.request && entry !== current.modelCatalogs.get(id))
      void loadModels(id, entry);
}
export async function refreshAIConfig() {
  publishCatalog(await api.providerSnapshot());
}
async function writeCatalog(
  send: () => Promise<ProviderSnapshot>,
  scan?: ScanReason,
) {
  try {
    const snapshot = await send();
    publishCatalog(snapshot, scan);
    return snapshot;
  } catch (error) {
    if ((error as { status?: number }).status === 412) await refreshAIConfig();
    throw error;
  }
}
// Scanning can add providers. Serialize edits behind it without locking the
// pickers while the dialog opens, and apply each edit to the latest snapshot.
export async function scanCatalog(reason: ScanReason) {
  const store = useReaderStore.getState();
  if (store.catalogScan) return store.catalogScan;
  if (store.aiModelSaving) throw new Error("正在保存助手设置");
  const catalogScan = writeCatalog(
    async () => api.scanProviders((await api.providerSnapshot()).revision),
    reason,
  );
  useReaderStore.setState({ catalogScan });
  try {
    return await catalogScan;
  } finally {
    useReaderStore.setState({ catalogScan: undefined });
  }
}
export async function changeCatalog(
  send: (revision: number) => Promise<ProviderSnapshot>,
) {
  const store = useReaderStore.getState();
  if (store.aiModelSaving) throw new Error("正在保存助手设置");
  useReaderStore.setState({ aiModelSaving: true });
  try {
    if (store.catalogScan) await store.catalogScan;
    return await writeCatalog(() =>
      send(useReaderStore.getState().catalogRevision),
    );
  } finally {
    useReaderStore.setState({ aiModelSaving: false });
  }
}
export const translationAssistant = (c: AIConfig) =>
  c.translationPaused ? "" : c.translationProvider || c.primary;
export async function loadLibraryPreferences() {
  const preferences = await api.libraryPreferences();
  useReaderStore.getState().setLibraryPreferences({
    ...preferences,
  });
}
let preferenceWrite = Promise.resolve();
let pendingFolderMove: Promise<void> | undefined;
/** Apply locally at once; writes are serialized so the last change wins. */
export function updateLibraryPreferences(
  patch: Partial<LibraryPreferences>,
  move?: { from: string; to?: string },
) {
  const state = useReaderStore.getState();
  const next = { ...state.libraryPreferences, ...patch };
  state.setLibraryPreferences(next);
  // Later snapshots can contain the optimistic tree. Only persist them if its
  // folder migration commits too.
  const dependency = pendingFolderMove;
  preferenceWrite = preferenceWrite
    .catch(() => {})
    .then(async () => {
      await dependency;
      if (move) await api.changeLibraryFolder(move.from, move.to, next.papers);
      else await api.saveLibraryPreferences(next);
    });
  if (move) {
    const migration = preferenceWrite
      .catch(async (error) => {
        state.setLibraryPreferences(state.libraryPreferences);
        // A lost response may follow a successful commit.
        const persisted = await api.libraryPreferences().catch(() => null);
        if (persisted) state.setLibraryPreferences(persisted);
        await refreshLibrary().catch(() => {});
        throw error;
      })
      .finally(() => {
        if (pendingFolderMove === migration) pendingFolderMove = undefined;
      });
    preferenceWrite = pendingFolderMove = migration;
  }
  return preferenceWrite;
}
let trashRevision = 0;
/** The trash of the current library; older responses never overwrite newer ones. */
export async function refreshTrash() {
  const revision = ++trashRevision;
  const trash = await api.trash();
  if (revision === trashRevision) useReaderStore.getState().setTrash(trash);
}
const openPapers = createPaperOpener({
  documents: () => useReaderStore.getState().documents,
  refresh: refreshDocuments,
  commit: (docs, target) => useReaderStore.getState().openMany(docs, target),
});
export const openLibraryDocuments = (docs: Document[]) =>
  openPapers({ ids: docs.map((doc) => doc.id), policy: "batch" });
// A missing document is false. Superseded requests have no result or user-facing error.
function singleResult({ status }: OpenResult) {
  return status === "superseded" ? undefined : status === "opened";
}
export const openLibraryDocument = (doc: Document) =>
  openPapers({ ids: [doc.id], policy: "single" }).then(singleResult);
export const openLinkTarget = (
  target: ReaderLinkTarget,
  current?: () => boolean,
) =>
  openPapers({ ids: [target.id], target, policy: "single" }, current).then(
    singleResult,
  );
export const openWhenParsed = (id: string, onWaiting: () => void) =>
  openPapers({ ids: [id], target: { id }, policy: "wait", onWaiting }).then(
    singleResult,
  );

// Cache only safe reproducibility settings in the shell, available after sidecar failure.
useReaderStore.subscribe((state, previous) => {
  if (state.theme === previous.theme && state.aiConfig === previous.aiConfig)
    return;
  if (typeof window !== "undefined")
    window.neoreadDesktop?.diagnosticSettings?.({
      ...state.theme,
      provider: state.aiConfig?.primary,
      chatModel: state.aiConfig?.models[state.aiConfig.primary],
      translationModel:
        state.aiConfig?.translationModels?.[
          translationAssistant(state.aiConfig)
        ],
    });
});
