import { AgentDeck } from "./AgentDeck";
import { ModelSelector, saveConfig } from "./ModelSelector";
import { Switch } from "@neoread/ui/components/switch";
import { Slider } from "@neoread/ui/components/slider";
import { PaperServiceSettings } from "./papers/PaperServiceSettings";
import { AutoTranslationSettings } from "./papers/AutoTranslationSettings";
import { TranslationPromptSettings } from "./TranslationPromptSettings";
import { CustomPromptSettings } from "./CustomPromptSettings";
import { useEffect, useLayoutEffect, useState } from "react";
import type { SettingsTarget } from "./settings-destinations";
import { OCRSettings } from "./OCRSettings";
import { LayoutSettings } from "./LayoutSettings";
import { FormulaSettings } from "./FormulaSettings";
import {
  FileText,
  Bot,
  Highlighter,
  Monitor,
  RefreshCw,
  RotateCcw,
} from "lucide-react";
import { LegacyAnnotationMigration } from "./LegacyAnnotationMigration";
import { DiagnosticExport } from "./DiagnosticExport";
import { PaperRefreshSettings } from "./PaperRefreshSettings";
import { PaperTitleTranslationSettings } from "./PaperTitleTranslationSettings";
import { LibraryLocationSettings } from "./LibraryLocationSettings";
import { CommandLineSettings } from "./CommandLineSettings";
import { PrimaryLanguagePicker } from "./PrimaryLanguagePicker";
import { choosePrimaryLanguage } from "./neoread-settings";
import { api } from "@neoread/api";
import {
  validBrandColor,
  type LibraryMode,
  type JournalRankConfig,
  type Provider,
  type ReaderTheme,
} from "@neoread/core";
import { Button } from "@neoread/ui/components/button";
import { Input } from "@neoread/ui/components/input";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@neoread/ui/components/dialog";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@neoread/ui/components/tabs";
import { CitePluginSettings } from "./cite/CitePluginSettings";
import { HighlightColorsEditor } from "./HighlightColorsEditor";
import { ProxySettings } from "./ProxySettings";
import {
  libraryMode,
  primaryLibraryMode,
  updateLibraryPreferences,
  useReaderStore,
} from "./store";
import { LibraryIcon, libraryModes } from "./LibraryModeSwitcher";
import { Checkbox } from "@neoread/ui/components/checkbox";
import { toast } from "sonner";
import { savePaperPreferences } from "./papers/actions";
import {
  columnOrder,
  showColumn,
  tableColumnLabel,
  visibleColumns,
} from "./papers/columns";
import { openExternalLink } from "./reading-links";
import { AppearancePicker } from "./AppearancePicker";
import { themeBrandColor, useResolvedTheme } from "./appearance";
function BrandColorSetting({
  theme,
  setTheme,
}: {
  theme: ReaderTheme;
  setTheme: (patch: Partial<ReaderTheme>) => void;
}) {
  const { mode, defaultColor, customColor } = themeBrandColor(
    useResolvedTheme(theme),
  );
  return (
    <div className="mt-3 flex items-center justify-between gap-3">
      <label htmlFor="brand-color" className="text-sm font-medium">
        主题色
      </label>
      <div className="flex items-center gap-2">
        {customColor && (
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            className="pointer-coarse:size-11"
            aria-label="恢复默认主题色"
            title="恢复默认主题色"
            onClick={() => {
              const brandColors = { ...theme.brandColors };
              delete brandColors[mode];
              setTheme({ brandColors });
            }}
          >
            <RotateCcw aria-hidden="true" />
          </Button>
        )}
        <Input
          key={mode}
          id="brand-color"
          type="color"
          value={customColor ?? defaultColor}
          className="h-8 w-9 cursor-pointer p-[3px] pointer-coarse:size-11"
          onChange={(event) => {
            const color = event.currentTarget.value;
            if (validBrandColor(color))
              setTheme({
                brandColors: { ...theme.brandColors, [mode]: color },
              });
          }}
        />
      </div>
    </div>
  );
}

export function Settings({
  open,
  onOpenChange,
  target,
}: {
  open: boolean;
  onOpenChange: (value: boolean) => void;
  /** Opens on the given target, e.g. from a notification or quick search. */
  target?: SettingsTarget;
}) {
  const [tab, setTab] = useState<string>("agent");
  useLayoutEffect(() => {
    if (open) setTab(target?.tab ?? "agent");
  }, [open, target?.tab]);
  useLayoutEffect(() => {
    if (!open || !target?.anchor || tab !== target.tab) return;
    const frame = requestAnimationFrame(() => {
      const element = document.getElementById(target.anchor!);
      if (!element) return;
      // Blocks other than OCR are not focus targets; the keyboard lands here.
      element.tabIndex = -1;
      element.focus({ preventScroll: true });
      element.scrollIntoView({ block: "start" });
    });
    return () => cancelAnimationFrame(frame);
    // Runs after the tab switch above, so the panel the block lives in is shown.
  }, [open, tab, target?.anchor, target?.tab]);

  const [providers, setProviders] = useState<Provider[]>([]);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!open) return;
    let active = true;
    const before = useReaderStore.getState().aiConfig;
    setLoading(true);
    void Promise.all([api.providers(), api.aiConfig()])
      .then(([list, c]) => {
        if (!active) return;
        setProviders(list);
        if (useReaderStore.getState().aiConfig === before) setAIConfig(c);
      })
      .catch((e) => {
        if (active) toast.error(e.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, revision]);
  const [journalRank, setJournalRank] = useState<JournalRankConfig | null>(
    null,
  );
  const [journalKey, setJournalKey] = useState("");
  const [journalSaving, setJournalSaving] = useState(false);
  useEffect(() => {
    if (!open) return;
    let mounted = true;
    void api
      .journalRankConfig()
      .then((config) => {
        if (mounted) setJournalRank(config);
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, [open]);
  const saveJournalRank = async (
    patch: Partial<
      Pick<JournalRankConfig, "enabled" | "filterMode" | "selected">
    >,
    key?: string,
  ) => {
    if (!journalRank) return;
    setJournalSaving(true);
    try {
      const saved = await api.saveJournalRankConfig({
        enabled: patch.enabled ?? journalRank.enabled,
        filterMode: patch.filterMode ?? journalRank.filterMode,
        selected: patch.selected ?? journalRank.selected,
        ...(key !== undefined ? { key } : {}),
      });
      setJournalRank(saved);
      setJournalKey("");
      window.dispatchEvent(new Event("neoread:journal-rank-config"));
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setJournalSaving(false);
    }
  };
  const {
    theme,
    setTheme,
    aiConfig: config,
    setAIConfig,
    aiModelSaving,
    libraryPreferences,
    documents,
  } = useReaderStore();
  const currentLibrary = libraryMode(libraryPreferences);
  const paperPreferences =
    useReaderStore((s) => s.libraryPreferences.papers) || {};
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-tour="settings"
        className="settings-dialog p-6 sm:max-w-3xl"
      >
        <DialogHeader>
          <DialogTitle>设置</DialogTitle>
          <DialogDescription className="sr-only">
            Agent 连接、显示、阅读、诊断与{libraryModes[currentLibrary].label}
          </DialogDescription>
        </DialogHeader>
        <Tabs value={tab} onValueChange={setTab} className="settings-tabs">
          <TabsList aria-label="设置分类" className="settings-nav">
            <TabsTrigger value="agent" data-tour="settings-agent-tab">
              <Bot />
              Agent
            </TabsTrigger>
            <TabsTrigger value="display">
              <Monitor />
              显示
            </TabsTrigger>
            <TabsTrigger value="reading">
              <Highlighter />
              阅读
            </TabsTrigger>
            <TabsTrigger value="diagnostics">
              <FileText />
              诊断
            </TabsTrigger>
            <TabsTrigger value="papers">
              <LibraryIcon library={currentLibrary} />
              {libraryModes[currentLibrary].label}
            </TabsTrigger>
          </TabsList>
          <TabsContent
            value="diagnostics"
            className="settings-panel"
            keepMounted
          >
            {window.neoreadDesktop?.proxySettings && (
              <div id="settings-proxy" data-settings-block>
                <ProxySettings open={open} />
              </div>
            )}
            <section id="settings-paper-refresh" data-settings-block>
              <PaperRefreshSettings open={open} />
            </section>
            <section id="settings-title-translation" data-settings-block>
              <PaperTitleTranslationSettings />
            </section>
            <section id="settings-annotation-migration" data-settings-block>
              <LegacyAnnotationMigration />
            </section>
            <section id="settings-logs" data-settings-block>
              <div className="flex items-start justify-between gap-3">
                <h3 className="shrink-0 pt-2 text-sm font-medium">本地日志</h3>
                <DiagnosticExport />
              </div>
              <p className="mt-2 text-xs leading-5 text-muted-foreground">
                导出最近 7
                天的本地日志，用于排查问题。不含你的文档、对话和批注，密钥等隐私信息会自动隐去。
              </p>
            </section>
          </TabsContent>
          <TabsContent value="display" className="settings-panel" keepMounted>
            <section id="settings-primary-mode" data-settings-block>
              <div className="flex items-center justify-between gap-3">
                <h3
                  id="primary-library-label"
                  className="shrink-0 text-sm font-medium"
                >
                  主要模式
                </h3>
                <Tabs
                  className="min-w-0"
                  value={primaryLibraryMode(libraryPreferences)}
                  onValueChange={(value) => {
                    if (value !== "papers" && value !== "books") return;
                    void updateLibraryPreferences({ primaryMode: value }).catch(
                      (error) => toast.error((error as Error).message),
                    );
                  }}
                >
                  <TabsList
                    aria-labelledby="primary-library-label"
                    className="w-full"
                  >
                    {(Object.keys(libraryModes) as LibraryMode[]).map(
                      (mode) => (
                        <TabsTrigger key={mode} value={mode}>
                          {libraryModes[mode].label}
                        </TabsTrigger>
                      ),
                    )}
                  </TabsList>
                </Tabs>
              </div>
            </section>
            <section id="settings-appearance" data-settings-block>
              <AppearancePicker
                theme={theme}
                setTheme={setTheme}
                layout="settings"
              />
              <BrandColorSetting theme={theme} setTheme={setTheme} />
            </section>
            <section
              id="settings-display-toggles"
              className="space-y-3"
              data-settings-block
            >
              <div className="flex items-center justify-between gap-3 text-sm">
                <div>
                  <label id="bilingual-titles-label" htmlFor="bilingual-titles">
                    双语标题
                  </label>
                  <p
                    id="bilingual-titles-description"
                    className="text-xs text-muted-foreground"
                  >
                    在原标题下显示已有译名，不会自动翻译。
                  </p>
                </div>
                <Switch
                  id="bilingual-titles"
                  aria-labelledby="bilingual-titles-label"
                  aria-describedby="bilingual-titles-description"
                  checked={libraryPreferences.showBilingualTitles === true}
                  onCheckedChange={(checked) =>
                    void updateLibraryPreferences({
                      showBilingualTitles: checked,
                    }).catch((error) => toast.error((error as Error).message))
                  }
                />
              </div>
              <div className="flex items-center justify-between gap-3 text-sm">
                <span id="authors-label">显示作者名称</span>
                <Switch
                  aria-labelledby="authors-label"
                  checked={paperPreferences.showAuthors !== false}
                  onCheckedChange={(checked) =>
                    void savePaperPreferences((prefs) => ({
                      ...prefs,
                      showAuthors: !!checked,
                    }))
                  }
                />
              </div>
              <div className="flex items-center justify-between gap-3 text-sm">
                <span id="motion-label">动态效果</span>
                <Switch
                  id="motion-enabled"
                  aria-labelledby="motion-label"
                  checked={theme.reducedMotion !== true}
                  onCheckedChange={(enabled) =>
                    setTheme({ reducedMotion: !enabled })
                  }
                />
              </div>
            </section>
            <section
              id="settings-annotation"
              className="space-y-3"
              data-settings-block
            >
              <div className="flex items-center justify-between gap-3 text-sm">
                <div>
                  <span id="selection-toolbar-context-label">
                    右键弹出高亮浮窗
                  </span>
                  <p
                    id="selection-toolbar-context-description"
                    className="text-xs text-muted-foreground"
                  >
                    关闭时选中文字即弹出；开启后选中文字再右键才弹出。
                  </p>
                </div>
                <Switch
                  aria-labelledby="selection-toolbar-context-label"
                  aria-describedby="selection-toolbar-context-description"
                  checked={theme.selectionToolbarOnContextMenu === true}
                  onCheckedChange={(checked) =>
                    setTheme({ selectionToolbarOnContextMenu: !!checked })
                  }
                />
              </div>
              <div className="flex items-center justify-between gap-3 text-sm">
                <span id="always-annotation-cards-label">始终显示批注浮窗</span>
                <Switch
                  aria-labelledby="always-annotation-cards-label"
                  checked={theme.alwaysShowAnnotationCards !== false}
                  onCheckedChange={(checked) =>
                    setTheme({ alwaysShowAnnotationCards: !!checked })
                  }
                />
              </div>
              <div className="flex items-center justify-between gap-4 text-sm">
                <span>批注浮窗透明度</span>
                <span className="rounded bg-muted px-2 py-0.5 tabular-nums">
                  {Math.round((theme.annotationCardOpacity ?? 0.8) * 100)}%
                </span>
              </div>
              <Slider
                thumbLabel="批注浮窗透明度"
                thumbAlignment="center"
                min={20}
                max={100}
                step={5}
                value={[Math.round((theme.annotationCardOpacity ?? 0.8) * 100)]}
                onValueChange={(value) => {
                  const next = Array.isArray(value) ? value[0] : value;
                  setTheme({ annotationCardOpacity: next / 100 });
                }}
              />
            </section>
            <section id="settings-table-columns" data-settings-block>
              <fieldset>
                <legend className="mb-1 text-sm font-medium">表格显示列</legend>
                <div className="grid grid-cols-4 gap-x-4 gap-y-3">
                  {columnOrder(paperPreferences).map((column) => (
                    <label
                      key={column}
                      htmlFor={`paper-column-${column}`}
                      className="flex min-w-0 items-center gap-2 text-sm"
                    >
                      <Checkbox
                        id={`paper-column-${column}`}
                        checked={visibleColumns(paperPreferences).includes(
                          column,
                        )}
                        onCheckedChange={(checked) =>
                          void savePaperPreferences((prefs) =>
                            showColumn(prefs, column, !!checked),
                          )
                        }
                      />
                      <span className="truncate">
                        {tableColumnLabel(column)}
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>
            </section>
          </TabsContent>
          <TabsContent value="reading" className="settings-panel" keepMounted>
            <section id="settings-primary-language" data-settings-block>
              <h3 className="text-sm font-medium">首语言</h3>
              <p className="mt-1 text-xs text-muted-foreground">
                与首语言相同的文档不会翻译，也只保留原文和重排。
              </p>
              <div className="mt-3">
                <PrimaryLanguagePicker
                  value={theme.primaryLanguage === "en" ? "en" : "zh"}
                  onChange={choosePrimaryLanguage}
                />
              </div>
            </section>
            <section id="settings-document-context" data-settings-block>
              <div className="flex items-center justify-between gap-3">
                <h3
                  id="document-context-label"
                  className="min-w-0 text-sm font-medium"
                >
                  对话阅读长度
                </h3>
                <Input
                  aria-labelledby="document-context-label"
                  className="w-48 shrink-0"
                  type="number"
                  min={8192}
                  max={1048576}
                  step={1024}
                  defaultValue={theme.documentContextTokens || ""}
                  placeholder="自动"
                  key={theme.documentContextTokens}
                  onBlur={(e) => {
                    const n = Number(e.currentTarget.value);
                    if (
                      Number.isInteger(n) &&
                      (n === 0 || n >= 8192) &&
                      n <= 1048576
                    )
                      setTheme({ documentContextTokens: n });
                    else
                      e.currentTarget.value = String(
                        theme.documentContextTokens || "",
                      );
                  }}
                />
              </div>
            </section>
            <section
              id="settings-reading-interaction"
              className="space-y-4"
              data-settings-block
            >
              <h3 className="text-sm font-medium">阅读交互</h3>
              <div className="flex items-center justify-between gap-4 text-sm">
                <span>自动复制选中文字</span>
                <Switch
                  aria-label="自动复制选中文字"
                  checked={theme.autoCopySelection === true}
                  onCheckedChange={(checked) =>
                    setTheme({ autoCopySelection: !!checked })
                  }
                />
              </div>
              <div className="flex items-center justify-between gap-4 text-sm">
                <span>
                  悬停时对照原文和译文
                  <span className="block text-xs text-muted-foreground">
                    悬停时提示另一侧对应的完整句子
                  </span>
                </span>
                <Switch
                  aria-label="悬停时对照原文和译文"
                  checked={theme.linkTranslationAnnotations !== false}
                  onCheckedChange={(checked) =>
                    setTheme({ linkTranslationAnnotations: !!checked })
                  }
                />
              </div>
              <div className="flex items-center justify-between gap-4 text-sm">
                <span>原文重排显示</span>
                <Switch
                  aria-label="原文重排显示"
                  checked={theme.sourceReflow === true}
                  onCheckedChange={(checked) =>
                    setTheme({ sourceReflow: !!checked })
                  }
                />
              </div>
              <div className="flex items-center justify-between gap-4 text-sm">
                <span>点击段落聚焦</span>
                <Switch
                  aria-label="点击段落聚焦"
                  checked={theme.blockFocus !== false}
                  onCheckedChange={(checked) =>
                    setTheme({ blockFocus: !!checked })
                  }
                />
              </div>
            </section>
            <OCRSettings open={open} />
            <div id="settings-layout" data-settings-block>
              <LayoutSettings theme={theme} setTheme={setTheme} />
            </div>
            <div id="settings-formula" data-settings-block>
              <FormulaSettings theme={theme} setTheme={setTheme} />
            </div>
            <section id="settings-highlight-colors" data-settings-block>
              <HighlightColorsEditor />
            </section>
          </TabsContent>
          <TabsContent value="papers" className="settings-panel" keepMounted>
            {window.neoreadDesktop?.libraryLocation && (
              <div id="settings-library-location" data-settings-block>
                <LibraryLocationSettings open={open} />
              </div>
            )}
            {currentLibrary === "papers" && (
              <>
                <div id="settings-cite-plugin" data-settings-block>
                  <CitePluginSettings open={open} />
                </div>
                <section id="settings-import" data-settings-block>
                  <h3 className="mb-3 text-sm font-medium">导入设置</h3>
                  <label className="flex items-center justify-between gap-4 text-sm">
                    <span>
                      导入 PDF 后自动补全论文信息
                      <span className="block text-xs text-muted-foreground">
                        根据 DOI 或 arXiv 编号在线补全标题、作者等信息
                      </span>
                    </span>
                    <Switch
                      aria-label="导入 PDF 后自动补全论文信息"
                      checked={paperPreferences.autoLookup !== false}
                      onCheckedChange={(checked) =>
                        void updateLibraryPreferences({
                          papers: {
                            ...paperPreferences,
                            autoLookup: !!checked,
                          },
                        }).catch((e) => toast.error(e.message))
                      }
                    />
                  </label>
                  <label className="mt-4 flex items-center justify-between gap-4 text-sm">
                    <span>
                      导入后生成文档概要
                      <span className="block text-xs text-muted-foreground">
                        使用已配置的文字模型生成，已有文档按需生成。
                      </span>
                    </span>
                    <Switch
                      aria-label="导入后生成文档概要"
                      checked={theme.autoGenerateOverview ?? false}
                      onCheckedChange={(checked) =>
                        setTheme({ autoGenerateOverview: !!checked })
                      }
                    />
                  </label>
                  <AutoTranslationSettings theme={theme} setTheme={setTheme} />
                </section>
                <section id="settings-journal-rank" data-settings-block>
                  <h3 className="mb-3 text-sm font-medium">期刊指标</h3>
                  <div className="flex items-center justify-between gap-4 text-sm">
                    <span>
                      在论文库显示 easyScholar 期刊指标
                      <span className="block text-xs text-muted-foreground">
                        填写 easyScholar 密钥后，可自动查询期刊分区和影响因子。
                        <a
                          href="https://www.easyscholar.cc/console/user/open"
                          target="_blank"
                          rel="noopener noreferrer"
                          className="underline underline-offset-4 hover:text-foreground"
                          onClick={(event) => {
                            event.preventDefault();
                            openExternalLink(event.currentTarget.href);
                          }}
                        >
                          前往 easyScholar 获取密钥
                        </a>
                      </span>
                    </span>
                    <Switch
                      aria-label="在论文库显示 easyScholar 期刊指标"
                      checked={journalRank?.enabled ?? true}
                      disabled={!journalRank || journalSaving}
                      onCheckedChange={(checked) =>
                        void saveJournalRank({ enabled: !!checked })
                      }
                    />
                  </div>
                  {journalRank?.enabled && (
                    <>
                      <div className="mt-4 flex items-center gap-2">
                        <Input
                          type="password"
                          autoComplete="off"
                          aria-label="easyScholar 密钥"
                          placeholder={
                            journalRank.hasKey
                              ? "已保存密钥；输入新密钥可替换"
                              : "输入 easyScholar 密钥"
                          }
                          value={journalKey}
                          onChange={(event) =>
                            setJournalKey(event.target.value)
                          }
                        />
                        <Button
                          variant="outline"
                          disabled={!journalKey.trim() || journalSaving}
                          onClick={() =>
                            void saveJournalRank({}, journalKey.trim())
                          }
                        >
                          保存
                        </Button>
                      </div>
                      <div className="mt-4 flex items-center gap-2 text-xs">
                        <span id="journal-rank-filter-label">指标筛选</span>
                        <Tabs
                          value={journalRank.filterMode}
                          className="ml-auto w-1/2 min-w-fit"
                          onValueChange={(value) => {
                            if (value !== "include" && value !== "exclude")
                              return;
                            void saveJournalRank({
                              filterMode: value,
                              selected:
                                value === "include"
                                  ? journalRank.available.map(
                                      (field) => field.key,
                                    )
                                  : [],
                            });
                          }}
                        >
                          <TabsList
                            aria-labelledby="journal-rank-filter-label"
                            className="w-full"
                          >
                            <TabsTrigger
                              value="include"
                              disabled={journalSaving}
                            >
                              只显示选中的指标
                            </TabsTrigger>
                            <TabsTrigger
                              value="exclude"
                              disabled={journalSaving}
                            >
                              隐藏选中的指标
                            </TabsTrigger>
                          </TabsList>
                        </Tabs>
                      </div>
                      <p className="mt-2 text-xs text-muted-foreground">
                        {journalRank.filterMode === "include"
                          ? "勾选要显示的指标。"
                          : "勾选不想显示的指标。"}
                        无数据或超出标题列宽度的标签会省略。
                      </p>
                      <div className="mt-2 grid grid-cols-4 gap-x-4 gap-y-2">
                        {journalRank.available.map((field) => (
                          <label
                            key={field.key}
                            className="flex min-w-0 items-center gap-2 text-xs"
                          >
                            <Checkbox
                              checked={journalRank.selected.includes(field.key)}
                              disabled={journalSaving}
                              onCheckedChange={(checked) =>
                                void saveJournalRank({
                                  selected: checked
                                    ? [...journalRank.selected, field.key]
                                    : journalRank.selected.filter(
                                        (value) => value !== field.key,
                                      ),
                                })
                              }
                            />
                            <span className="truncate" title={field.name}>
                              {field.name}
                            </span>
                          </label>
                        ))}
                      </div>
                    </>
                  )}
                </section>
                <div id="settings-paper-service" data-settings-block>
                  <PaperServiceSettings open={open} />
                </div>
              </>
            )}
          </TabsContent>
          <TabsContent value="agent" className="settings-panel" keepMounted>
            <section data-tour="agent-section" data-detecting={loading}>
              <div id="settings-agent-connection" data-tour="agent-connection">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-medium">本机助手</h3>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="重新检测 Agent"
                    data-tour="agent-refresh"
                    disabled={loading}
                    onClick={() => setRevision((r) => r + 1)}
                  >
                    <RefreshCw className={loading ? "animate-spin" : ""} />
                  </Button>
                </div>
                <AgentDeck providers={providers} />
              </div>
              {config && (
                <div
                  className="mt-4 flex flex-col gap-3"
                  id="settings-task-models"
                  data-tour="task-models"
                >
                  <ModelSelector providers={providers} revision={revision} />
                  <ModelSelector
                    task="translation"
                    providers={providers}
                    revision={revision}
                  />
                </div>
              )}
            </section>
            {config && (
              <label
                id="settings-web-search"
                data-settings-block
                className="flex items-center justify-between gap-3 text-sm"
              >
                允许助手联网搜索
                <Switch
                  checked={!!config.webSearch}
                  disabled={aiModelSaving}
                  onCheckedChange={(webSearch) =>
                    void saveConfig((c) => ({ ...c, webSearch }))
                  }
                />
              </label>
            )}
            <div id="settings-command-line" data-settings-block>
              <CommandLineSettings open={open} />
            </div>
            {config && (
              <div id="settings-translation-prompt" data-settings-block>
                <TranslationPromptSettings
                  value={config.translationPrompt ?? ""}
                  disabled={aiModelSaving}
                  onSave={(translationPrompt) =>
                    saveConfig((latest) => ({ ...latest, translationPrompt }))
                  }
                />
              </div>
            )}
            <div id="settings-custom-prompts" data-settings-block>
              <CustomPromptSettings />
            </div>
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
