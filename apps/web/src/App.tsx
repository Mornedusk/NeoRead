import { LibraryIndex } from "./papers/library-index";
import { useShortcut, loadBindings, isMac } from "./shortcuts/shortcuts";
import {
  choosePrimaryLanguage,
  useSaveReaderSettings,
} from "./neoread-settings";
import {
  Activity,
  lazy,
  Suspense,
  useEffect,
  useInsertionEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Activity as ActivityIcon,
  BookOpen,
  Search,
  Settings2,
  Command,
  CirclePlus,
  Info,
} from "lucide-react";
import { Spinner } from "@neoread/ui/components/spinner";
import { version } from "../../desktop/package.json";
import { api } from "@neoread/api";
import type { Document } from "@neoread/core";
import { Button } from "@neoread/ui/components/button";
import { TooltipProvider } from "@neoread/ui/components/tooltip";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@neoread/ui/components/dialog";
import { toast } from "sonner";
import { useAgentWaitNotice } from "./agent-wait-notice";
import { Toaster } from "@neoread/ui/components/sonner";
import { NoteImagePreviewHost } from "./NoteImage";
import {
  useReaderStore,
  refreshAIConfig,
  refreshLibrary,
  loadLibraryPreferences,
  refreshTrash,
  openLinkTarget,
  openWhenParsed,
  openLibraryDocument,
  openLibraryDocuments,
  documentTabsShown,
} from "./store";
import { PaperLibrary } from "./papers/PaperLibrary";
import { LibrarySidebar } from "./LibrarySidebar";
import { LibrarySidebarResizer } from "./LibrarySidebarResizer";
import { usePaperUI } from "./papers/state";
import { ImportPaperDialog } from "./papers/ImportPaperDialog";
import { PrimaryLanguageDialog } from "./PrimaryLanguageDialog";
import {
  searchSettingsDestinations,
  settingsTabLabels,
  type SettingsTarget,
} from "./settings-destinations";
import { DocumentTabs, ReadingWorkspaces } from "./DocumentTabs";
import { flushProgress } from "./progress";
import { TaskManager } from "./TaskManager";
import {
  useProcessing,
  refreshProcessing,
  openTaskCenter,
} from "./processing-center";
import { observeReparsedLayouts } from "./reparse-document";
import { applyDocumentTheme, useResolvedTheme } from "./appearance";
import { filterPapers } from "./papers/model";
import { SearchInput } from "./SearchInput";
import { openExternalLink } from "./reading-links";
const Settings = lazy(() =>
  import("./Settings").then(({ Settings }) => ({ default: Settings })),
);

export function App() {
  const {
    documents,
    active,
    tabIds,
    closedTabGroups,
    theme,
    setTheme,
    open,
    trash,
  } = useReaderStore();
  const resolvedTheme = useResolvedTheme(theme);
  const { jobs } = useProcessing(documents);
  useEffect(() => observeReparsedLayouts(jobs), [jobs]);
  const jobsById = useMemo(
    () => new Map(jobs.map((job) => [job.documentId, job])),
    [jobs],
  );
  const [settings, setSettings] = useState<boolean>();
  const [settingsTarget, setSettingsTarget] = useState<SettingsTarget>();
  const openSettings = (target?: SettingsTarget) => {
    setSettingsTarget(target);
    setSettings(true);
  };
  useAgentWaitNotice(jobs, () =>
    openSettings({ tab: "agent", anchor: "settings-task-models" }),
  );
  const [about, setAbout] = useState(false);
  const [commandQuery, setCommandQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [settingsHydrated, setSettingsHydrated] = useState(false);
  const [command, setCommand] = useState(false);
  const [importingPaper, setImportingPaper] = useState(false);
  const taskAfterSearch = useRef(false);
  const [nav, setNav] = useState(true);
  useShortcut("libraryLeft", () => setNav((value) => !value), !active);
  useShortcut("search", () => setCommand(true), !active);
  useShortcut("settings", () => setSettings(true), !settings);
  useEffect(() => {
    const refresh = () =>
      void refreshAIConfig().catch((error) => toast.error(error.message));
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, []);
  const fileRef = useRef<HTMLInputElement>(null);
  const fileFolderRef = useRef("");
  useEffect(() => {
    Promise.all([
      refreshLibrary(),
      loadLibraryPreferences(),
      loadBindings().catch(() =>
        toast.error("快捷键设置读取失败，暂时使用默认快捷键。"),
      ),
      api.settings().then((value) => {
        setTheme(value);
        setSettingsHydrated(true);
      }),
    ])
      .then(() => useReaderStore.getState().restoreSession())
      .catch((e) => toast.error(e.message))
      .finally(() => {
        setLoading(false);
      });
  }, [setTheme]);
  useEffect(() => {
    if (loading) return;
    void refreshTrash().catch((e) => toast.error(e.message));
  }, [loading]);
  useSaveReaderSettings(theme, settingsHydrated);
  const {
    mode: themeMode,
    pdfDarkContrast: themeContrast,
    brandColors,
  } = resolvedTheme;
  useInsertionEffect(() => {
    applyDocumentTheme({
      mode: themeMode,
      pdfDarkContrast: themeContrast,
      brandColors,
    });
  }, [themeMode, themeContrast, brandColors]);
  useEffect(() => {
    void window.neoreadDesktop
      ?.setAppearance(theme.appearance ?? "system", {
        pdfDarkContrast: theme.pdfDarkContrast,
        systemLightMode: theme.systemLightMode,
        systemDarkContrast: theme.systemDarkContrast,
      })
      .catch((e) => toast.error(e.message));
  }, [
    resolvedTheme.mode,
    resolvedTheme.pdfDarkContrast,
    theme.appearance,
    theme.pdfDarkContrast,
    theme.systemLightMode,
    theme.systemDarkContrast,
  ]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        setCommand((v) => !v);
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "o") {
        e.preventDefault();
        chooseFiles();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  const currentFolder = () => {
    const view = usePaperUI.getState().view;
    return view.startsWith("folder:") || view.startsWith("smart:") ? view : "";
  };
  const chooseFiles = (folder = currentFolder()) => {
    if (window.neoreadDesktop) {
      setBusy(true);
      void window.neoreadDesktop
        .importFiles(folder)
        .catch((e) => toast.error(e.message))
        .finally(() => setBusy(false));
    } else {
      fileFolderRef.current = folder;
      fileRef.current?.click();
    }
  };
  const openOpened = (id: string) =>
    openWhenParsed(id, () => toast.info("论文正在处理，好了会自动打开"))
      .then((found) => {
        if (found === false) toast.error("找不到这份文档，可能已经被删除了");
      })
      .catch((e) => toast.error((e as Error).message));
  useEffect(() => {
    if (loading) return;
    return window.neoreadDesktop?.onOpenFiles?.(({ documents }) => {
      if (documents[0]) void openOpened(documents[0]);
    });
  }, [loading]);
  useEffect(() => {
    if (loading) return;
    return window.neoreadDesktop?.onOpenLink?.((target) => {
      void openLinkTarget(target)
        .then((found) => {
          if (found === false) toast.error("找不到这份文档，可能已经被删除了");
        })
        .catch((e) => toast.error((e as Error).message));
    });
  }, [loading]);
  useEffect(
    () =>
      window.neoreadDesktop?.onLibraryChanged(() => {
        void refreshProcessing();
        void refreshLibrary().catch((e) => toast.error(e.message));
      }),
    [],
  );
  const importFiles = async (files: File[], folder = currentFolder()) => {
    const accepted = files.filter((file) => /\.pdf$/i.test(file.name));
    if (accepted.length < files.length)
      toast.info("仅支持 PDF，已跳过其他文件");
    if (!accepted.length) return;
    setBusy(true);
    try {
      for (const file of accepted) await api.import(file, folder);
      await refreshLibrary();
      void refreshProcessing();
      toast.success("已导入 " + accepted.length + " 个文件");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const openDocument = (doc: Document) => {
    void openLibraryDocument(doc)
      .then(async (opened) => {
        if (opened === false) toast.error("找不到这份文档，可能已经被删除了");
        if (!opened) return;
        await api.update(doc.id, {});
      })
      .catch((e) => toast.error(e.message));
  };
  const showLibrary = () => {
    open(null);
    void flushProgress()
      .then(refreshLibrary)
      .catch((e) => toast.error(e.message));
  };
  useShortcut("primaryLibrary", showLibrary, !loading);
  const tabsShown = documentTabsShown({ tabIds, closedTabGroups });
  const openDocuments = async (docs: Document[]) => {
    const result = await openLibraryDocuments(docs);
    if (result.opened.length)
      void api
        .update(result.opened[0], {})
        .catch((e) => toast.error(e.message));
    return result;
  };
  const searchResults = useMemo(
    () =>
      command
        ? filterPapers(documents, "all", commandQuery, "opened", new Map())
        : [],
    [documents, commandQuery, command],
  );
  const settingsResults = useMemo(
    () => searchSettingsDestinations(commandQuery),
    [commandQuery],
  );
  return (
    <TooltipProvider>
      <div
        className="app"
        data-platform={window.neoreadDesktop?.platform}
        data-startup-ready={!loading || undefined}
        data-has-tabs={tabsShown || undefined}
        onDragOver={(e) => {
          e.preventDefault();
        }}
        onDrop={(e) => {
          e.preventDefault();
          void importFiles(Array.from(e.dataTransfer.files));
        }}
      >
        <input
          type="file"
          ref={fileRef}
          hidden
          multiple
          accept=".pdf"
          onChange={(e) => {
            void importFiles(
              Array.from(e.target.files || []),
              fileFolderRef.current,
            );
            e.target.value = "";
          }}
        />
        <DocumentTabs
          onSelect={openDocument}
          onLibrary={showLibrary}
          onNew={() => {
            showLibrary();
            setCommand(true);
          }}
        />
        <ReadingWorkspaces
          theme={resolvedTheme}
          jobs={jobs}
          onLibrary={showLibrary}
          onSettings={openSettings}
        />
        {/* The library stays mounted while a document is open, like a
            background tab: returning to it re-renders nothing, and its
            effects (shortcuts, paste import) pause while hidden. */}
        <Activity mode={active ? "hidden" : "visible"}>
          <LibraryIndex documents={documents}>
            <div
              id="reader-library-panel"
              className="library-tab-panel"
              role="tabpanel"
              aria-labelledby={tabsShown ? "reader-library-tab" : undefined}
              tabIndex={-1}
            >
              <aside
                className={`library-sidebar ${nav ? "" : "collapsed"}`}
                inert={!nav}
              >
                <div className="library-sidebar-header">
                  <h1 className="text-sm font-medium">文献库</h1>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label="快速查找"
                    title={`快速查找（${isMac() ? "⌘ K" : "Ctrl + K"}）`}
                    onClick={() => setCommand(true)}
                  >
                    <Search className="size-4.5" />
                  </Button>
                </div>
                <LibrarySidebar
                  jobs={jobsById}
                  trashCount={trash.length}
                  openDocument={openDocument}
                  onNewCategory={() => usePaperUI.getState().setNaming([])}
                />
                <div className="sidebar-bottom">
                  <Button
                    className="mb-2 h-10 w-full gap-2 rounded-full"
                    onClick={() => setImportingPaper(true)}
                    disabled={busy}
                  >
                    {busy ? (
                      <Spinner className="size-4" />
                    ) : (
                      <CirclePlus className="size-4" />
                    )}
                    <span>{busy ? "导入中…" : "导入文献"}</span>
                  </Button>
                  <Button
                    variant="ghost"
                    className="nav-item"
                    onClick={() => setSettings(true)}
                  >
                    <Settings2 />
                    设置
                  </Button>
                  <Button
                    variant="ghost"
                    className="nav-item"
                    onClick={() => setAbout(true)}
                  >
                    <Info className="size-4" />
                    <span>
                      关于{" "}
                      <span className="text-muted-foreground/70">
                        ({version})
                      </span>
                    </span>
                  </Button>
                </div>
              </aside>
              {nav && <LibrarySidebarResizer />}
              <PaperLibrary
                openDocuments={openDocuments}
                documents={documents}
                trash={trash}
                jobs={jobsById}
                loading={loading}
                openDocument={openDocument}
                navOpen={nav}
                onToggleNav={() => setNav(!nav)}
                onSettings={() =>
                  openSettings({ tab: "agent", anchor: "settings-task-models" })
                }
              />
            </div>
          </LibraryIndex>
        </Activity>
        <TaskManager
          documents={documents}
          jobsById={jobsById}
          tabsShown={tabsShown}
          reading={!!active}
          settingsOpen={settings}
          openDocument={openDocument}
          openSettings={openSettings}
        />
        {settings !== undefined && (
          <Suspense fallback={null}>
            <Settings
              open={settings}
              target={settingsTarget}
              onOpenChange={(open) => {
                setSettings(open);
                if (!open) setSettingsTarget(undefined);
              }}
            />
          </Suspense>
        )}
        <ImportPaperDialog
          open={importingPaper}
          onOpenChange={setImportingPaper}
          onChooseFiles={(folder) => chooseFiles(folder)}
        />
        <Dialog open={about} onOpenChange={setAbout}>
          <DialogContent className="sm:max-w-sm">
            <DialogHeader>
              <DialogTitle>关于 NeoRead</DialogTitle>
              <DialogDescription>PDF 阅读器</DialogDescription>
            </DialogHeader>
            <dl className="space-y-2 text-sm">
              <div className="flex items-center justify-between">
                <dt className="text-muted-foreground">版本</dt>
                <dd>{version}</dd>
              </div>
              <div className="flex items-center justify-between">
                <dt className="text-muted-foreground">官网</dt>
                <dd>
                  <a
                    href="https://neoread.app"
                    className="underline-offset-4 hover:underline"
                    onClick={(e) => {
                      e.preventDefault();
                      openExternalLink("https://neoread.app");
                    }}
                  >
                    neoread.app
                  </a>
                </dd>
              </div>
            </dl>
          </DialogContent>
        </Dialog>
        <Dialog
          open={command}
          onOpenChange={setCommand}
          onOpenChangeComplete={(visible) => {
            if (!visible && taskAfterSearch.current) {
              taskAfterSearch.current = false;
              openTaskCenter();
            }
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <Command size={18} />
                快速查找
                <kbd className="rounded border border-border bg-muted px-1.5 font-sans text-xs font-normal text-muted-foreground">
                  {isMac() ? "⌘ K" : "Ctrl K"}
                </kbd>
              </DialogTitle>
              <DialogDescription>
                搜索文献库与设置，或打开常用操作。
              </DialogDescription>
            </DialogHeader>
            <SearchInput
              autoFocus
              aria-label="快速查找"
              placeholder="搜索标题、作者、标签、设置…"
              value={commandQuery}
              onChange={(e) => setCommandQuery(e.target.value)}
              onClear={() => setCommandQuery("")}
            />
            <div className="min-w-0 max-h-72 space-y-1 overflow-auto">
              {"处理任务 进度 解析 识别 翻译 队列 监视".includes(
                commandQuery.trim(),
              ) && (
                <Button
                  variant="ghost"
                  className="w-full justify-start"
                  onClick={() => {
                    taskAfterSearch.current = true;
                    setCommand(false);
                  }}
                >
                  <ActivityIcon />
                  处理任务
                </Button>
              )}
              {searchResults.map((d) => (
                <Button
                  key={d.id}
                  variant="ghost"
                  className="min-w-0 w-full justify-start"
                  title={d.title}
                  onClick={() => {
                    openDocument(d);
                    setCommand(false);
                  }}
                >
                  <BookOpen />
                  <span className="min-w-0 flex-1 truncate text-left">
                    {d.title}
                  </span>
                </Button>
              ))}
              {settingsResults.length > 0 && (
                <p className="pt-2 text-xs text-muted-foreground">设置</p>
              )}
              {settingsResults.map((destination) => (
                <Button
                  key={destination.id}
                  variant="ghost"
                  className="min-w-0 w-full justify-start"
                  title={`${settingsTabLabels[destination.tab]} › ${destination.title}`}
                  onClick={() => {
                    setCommand(false);
                    openSettings({
                      tab: destination.tab,
                      anchor: destination.id,
                    });
                  }}
                >
                  <Settings2 />
                  <span className="min-w-0 flex-1 truncate text-left">
                    {destination.title}
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {settingsTabLabels[destination.tab]}
                  </span>
                </Button>
              ))}
              {!settingsResults.length && (
                <Button
                  variant="ghost"
                  className="w-full justify-start"
                  onClick={() => {
                    setCommand(false);
                    openSettings();
                  }}
                >
                  <Settings2 />
                  打开设置
                </Button>
              )}
            </div>
          </DialogContent>
        </Dialog>
        <PrimaryLanguageDialog
          open={settingsHydrated && !theme.primaryLanguage}
          onChoose={choosePrimaryLanguage}
        />
        <NoteImagePreviewHost />
        <Toaster
          richColors
          position="bottom-right"
          theme={resolvedTheme.mode === "dark" ? "dark" : "light"}
        />
      </div>
    </TooltipProvider>
  );
}
