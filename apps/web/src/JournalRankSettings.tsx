import { useState } from "react";
import type { JournalRankConfig } from "@neoread/core";
import { Button } from "@neoread/ui/components/button";
import { Switch } from "@neoread/ui/components/switch";
import { Checkbox } from "@neoread/ui/components/checkbox";
import { Input } from "@neoread/ui/components/input";
import { Tabs, TabsList, TabsTrigger } from "@neoread/ui/components/tabs";
import { toast } from "sonner";
import { openExternalLink } from "./reading-links";
import { journalRankResource, useJournalRank } from "./papers/journal-rank";

export function JournalRankSettings() {
  const { config: journalRank, status } = useJournalRank();
  const journalSaving = status === "saving";
  const [journalKey, setJournalKey] = useState("");
  const saveJournalRank = async (
    patch: Partial<
      Pick<JournalRankConfig, "enabled" | "filterMode" | "selected">
    >,
    key?: string,
  ) => {
    if (!journalRank) return;
    const { enabled, filterMode, selected } = journalRank;
    try {
      await journalRankResource.save({
        enabled,
        filterMode,
        selected,
        ...patch,
        ...(key !== undefined ? { key } : {}),
      });
    } catch {
      toast.error("期刊指标设置保存失败，请重试。");
    } finally {
      setJournalKey("");
    }
  };
  return (
    <section id="settings-journal-rank" data-settings-block>
      <h3 className="mb-3 text-sm font-medium">期刊指标</h3>
      {status === "error" && (
        <p role="alert" className="text-sm">
          期刊指标设置读取失败。
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void journalRankResource.load()}
          >
            重试
          </Button>
        </p>
      )}
      <div className="flex items-center justify-between gap-4 text-sm">
        <span>
          在文献库显示 easyScholar 期刊指标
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
          aria-label="在文献库显示 easyScholar 期刊指标"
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
              disabled={journalSaving}
              autoComplete="off"
              aria-label="easyScholar 密钥"
              placeholder={
                journalRank.hasKey
                  ? "已保存密钥；输入新密钥可替换"
                  : "输入 easyScholar 密钥"
              }
              value={journalKey}
              onChange={(event) => setJournalKey(event.target.value)}
            />
            <Button
              variant="outline"
              disabled={!journalKey.trim() || journalSaving}
              onClick={() => void saveJournalRank({}, journalKey.trim())}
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
                if (value !== "include" && value !== "exclude") return;
                void saveJournalRank({
                  filterMode: value,
                  selected:
                    value === "include"
                      ? journalRank.available.map((field) => field.key)
                      : [],
                });
              }}
            >
              <TabsList
                aria-labelledby="journal-rank-filter-label"
                className="w-full"
              >
                <TabsTrigger value="include" disabled={journalSaving}>
                  只显示选中的指标
                </TabsTrigger>
                <TabsTrigger value="exclude" disabled={journalSaving}>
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
  );
}
