import { tone, type Tone } from "./tone";
import { AgentDeck } from "./AgentDeck";
import { ModelSelector, saveConfig } from "./ModelSelector";
import { Switch } from "@neoread/ui/components/switch";
import { Slider } from "@neoread/ui/components/slider";
import { PaperServiceSettings } from "./papers/PaperServiceSettings";
import { AutoTranslationSettings } from "./papers/AutoTranslationSettings";
import { TranslationPromptSettings } from "./TranslationPromptSettings";
import { CustomPromptSettings } from "./CustomPromptSettings";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  normalizeSettingsTarget,
  settingAvailable,
  settingsTabs,
  settingsTabLabels,
  type SettingsTab,
  type SettingsTarget,
} from "./settings-destinations";
import { EngineHardwareSettings } from "./EngineHardwareSettings";
import { LocalModelSettings } from "./LocalModelSettings";
import { LayoutSettings } from "./LayoutSettings";
import { FormulaSettings } from "./FormulaSettings";
import {
  FileText,
  Bot,
  Cpu,
  Highlighter,
  Library,
  type LucideIcon,
  Monitor,
  RotateCcw,
} from "lucide-react";
import { LegacyAnnotationMigration } from "./LegacyAnnotationMigration";
import { DiagnosticExport } from "./DiagnosticExport";
import { PaperRefreshSettings } from "./PaperRefreshSettings";
import { PaperTitleTranslationSettings } from "./PaperTitleTranslationSettings";
import { LibraryLocationSettings } from "./LibraryLocationSettings";
import { ShortcutPanel } from "./shortcuts/ShortcutPanel";
import { CommandLineSettings } from "./CommandLineSettings";
import { PrimaryLanguagePicker } from "./PrimaryLanguagePicker";
import { choosePrimaryLanguage } from "./neoread-settings";
import { useSettingsAnchor } from "./settings-destinations-focus";
import { JournalRankSettings } from "./JournalRankSettings";
import { validBrandColor, type ReaderTheme } from "@neoread/core";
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
import { HighlightColorsEditor } from "./HighlightColorsEditor";
import { ProxySettings } from "./ProxySettings";
import { updateLibraryPreferences, useReaderStore } from "./store";
import { Checkbox } from "@neoread/ui/components/checkbox";
import { toast } from "sonner";
import { savePaperPreferences } from "./papers/actions";
import {
  columnOrder,
  showColumn,
  tableColumnLabel,
  visibleColumns,
} from "./papers/columns";

import { AppearancePicker } from "./AppearancePicker";
import {
  defaultBrandColor,
  themeBrandColor,
  useResolvedTheme,
} from "./appearance";
function BrandColorSetting({
  theme,
  setTheme,
}: {
  theme: ReaderTheme;
  setTheme: (patch: Partial<ReaderTheme>) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const { mode, customColor } = themeBrandColor(useResolvedTheme(theme));
  useLayoutEffect(() => {
    if (input.current) input.current.value = customColor ?? defaultBrandColor();
  }, [mode, customColor]);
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
          ref={input}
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

const tabIcons: Record<SettingsTab, [LucideIcon, Tone]> = {
  agent: [Bot, "agent"],
  engine: [Cpu, "archive"],
  display: [Monitor, "reading"],
  reading: [Highlighter, "attention"],
  diagnostics: [FileText, "discovery"],
  papers: [Library, "library"],
};

// Scroll only the horizontal strip, leaving the dialog and its panel in place.
function revealTab(button: HTMLElement | null) {
  const nav = button?.parentElement;
  if (!button || !nav || nav.scrollWidth <= nav.clientWidth) return;
  const left = button.offsetLeft - 3;
  const right = button.offsetLeft + button.offsetWidth + 3;
  if (left < nav.scrollLeft) nav.scrollLeft = left;
  else if (right > nav.scrollLeft + nav.clientWidth)
    nav.scrollLeft = right - nav.clientWidth;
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
  // Resolve before rendering any mounted panel. A new open or navigation
  // must never activate the last session's tab, even for one effect cycle.
  const destination = useMemo(
    () => normalizeSettingsTarget(target),
    [open, target],
  );
  const [selection, select] = useState<{
    destination: SettingsTarget;
    tab: string;
  }>();
  const tab =
    selection?.destination === destination ? selection.tab : destination.tab;
  useSettingsAnchor(open, tab, destination);
  const theme = useReaderStore((state) => state.theme);
  const setTheme = useReaderStore((state) => state.setTheme);
  const config = useReaderStore((state) => state.aiConfig);
  const providers = useReaderStore((state) => state.providers);
  const aiModelSaving = useReaderStore((state) => state.aiModelSaving);
  const libraryPreferences = useReaderStore(
    (state) => state.libraryPreferences,
  );
  const paperPreferences = libraryPreferences.papers ?? {};
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="settings-dialog p-6 sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>设置</DialogTitle>
          <DialogDescription className="sr-only">
            Agent 连接、本地引擎、显示、阅读、诊断与文献库
          </DialogDescription>
        </DialogHeader>
        <Tabs
          value={tab}
          onValueChange={(tab) => select({ destination, tab })}
          className="settings-tabs"
        >
          <TabsList aria-label="设置分类" className="settings-nav">
            {settingsTabs.map((name) => {
              const [Icon, color] = tabIcons[name];
              return (
                <TabsTrigger
                  value={name}
                  key={name}
                  ref={tab === name ? revealTab : undefined}
                  onFocus={(event) => revealTab(event.currentTarget)}
                >
                  <Icon {...tone(color)} aria-hidden="true" />
                  {settingsTabLabels[name]}
                </TabsTrigger>
              );
            })}
          </TabsList>
          <TabsContent value="engine" className="settings-panel" keepMounted>
            <EngineHardwareSettings
              open={open}
              active={open && tab === "engine"}
            />
            <LocalModelSettings open={open} active={open && tab === "engine"} />
            <div id="settings-layout" data-settings-block>
              <LayoutSettings theme={theme} setTheme={setTheme} />
            </div>
          </TabsContent>
          <TabsContent
            value="diagnostics"
            className="settings-panel"
            keepMounted
          >
            {settingAvailable("settings-proxy") && (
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
            <div id="settings-shortcuts" data-settings-block>
              {tab === "display" && <ShortcutPanel />}
            </div>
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
            <div id="settings-formula" data-settings-block>
              <FormulaSettings theme={theme} setTheme={setTheme} />
            </div>
            <section id="settings-highlight-colors" data-settings-block>
              <HighlightColorsEditor />
            </section>
          </TabsContent>
          <TabsContent value="papers" className="settings-panel" keepMounted>
            {settingAvailable("settings-library-location") && (
              <div id="settings-library-location" data-settings-block>
                <LibraryLocationSettings open={open} />
              </div>
            )}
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
              <AutoTranslationSettings theme={theme} setTheme={setTheme} />
            </section>
            {open && <JournalRankSettings />}
            <div id="settings-paper-service" data-settings-block>
              <PaperServiceSettings open={open} />
            </div>
          </TabsContent>
          <TabsContent value="agent" className="settings-panel" keepMounted>
            <section>
              <AgentDeck open={open} />
              {config && (
                <div
                  className="mt-4 flex flex-col gap-3"
                  id="settings-task-models"
                >
                  <ModelSelector providers={providers} />
                  <ModelSelector task="translation" providers={providers} />
                </div>
              )}
            </section>
            {settingAvailable("settings-command-line") && (
              <div id="settings-command-line" data-settings-block>
                <CommandLineSettings open={open} />
              </div>
            )}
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
