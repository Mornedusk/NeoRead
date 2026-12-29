import { TaskSlot } from "../TaskSlot";
import {
  X,
  LayoutGrid,
  Table2,
  Network,
  PanelLeft,
  Search,
  Trash2,
} from "lucide-react";

import type { Document, PaperSort } from "@neoread/core";
import { Button } from "@neoread/ui/components/button";

import { Tabs, TabsList, TabsTrigger } from "@neoread/ui/components/tabs";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@neoread/ui/components/select";

import { savePaperPreferences } from "./actions";

import { tagKey, sortLabels } from "./model";
import { usePaperUI } from "./state";

import { SearchInput } from "../SearchInput";

export function PaperToolbar({
  navOpen,
  onToggleNav,
  title,
  ui,
  visible,
  table,
  graph,
  sort,
  layout,
}: {
  navOpen: boolean;
  onToggleNav: () => void;
  title: string;
  ui: ReturnType<typeof usePaperUI.getState>;
  visible: Document[];
  table: boolean;
  graph: boolean;
  sort: PaperSort;
  layout: "card" | "table" | "graph";
}) {
  const { view, tagFilter, query } = ui;
  return (
    <header className="library-topbar">
      <div className="flex min-w-0 items-center gap-3">
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="切换侧栏"
          aria-expanded={navOpen}
          onClick={onToggleNav}
        >
          <PanelLeft />
        </Button>
        <h1 className="library-title truncate">{title}</h1>
        {view !== "trash" && tagFilter.tags.length > 0 && (
          <div
            className="paper-tag-summary"
            role="region"
            aria-label="当前标签条件"
          >
            <span>{tagFilter.match === "all" ? "全部 AND" : "任一 OR"}</span>
            {tagFilter.tags.map((tag) => (
              <Button
                key={tagKey(tag)}
                variant="secondary"
                size="xs"
                title={tag}
                aria-label={`取消标签筛选 ${tag}`}
                onClick={() =>
                  ui.setTagFilter({
                    ...tagFilter,
                    tags: tagFilter.tags.filter((item) => item !== tag),
                  })
                }
              >
                <span className="max-w-40 truncate">{tag}</span>
                <X className="size-3" />
              </Button>
            ))}
            <span className="tabular-nums">{visible.length} 篇</span>
            <Button
              variant="destructive-ghost"
              size="icon-xs"
              aria-label="清除当前标签条件"
              title="清除当前标签条件"
              onClick={() => ui.setTagFilter({ ...tagFilter, tags: [] })}
            >
              <Trash2 />
            </Button>
          </div>
        )}
        {view !== "trash" && tagFilter.tags.length === 0 && (
          <span className="text-xs text-muted-foreground">
            {visible.length}
          </span>
        )}
      </div>
      {view !== "trash" && (
        <div className="library-controls flex items-center gap-2">
          <div className="search-field">
            <Search className="size-4" />
            <SearchInput
              aria-label="搜索论文"
              placeholder="标题、作者、出处、DOI、摘要、标签…"
              title="空格分隔的词需全部命中，不支持 AND/OR 表达式；标签组合可点击表格标签列筛选"
              value={query}
              onChange={(e) => ui.setQuery(e.target.value)}
              onClear={() => ui.setQuery("")}
            />
          </div>
          {/* Table column headers sort the table themselves. */}
          {!table && !graph && (
            <Select
              value={sort}
              onValueChange={(value) => {
                if (value)
                  void savePaperPreferences((p) => ({
                    ...p,
                    sort: value as PaperSort,
                    sortReverse: false,
                  }));
              }}
            >
              <SelectTrigger size="sm" aria-label="排序">
                <SelectValue>{sortLabels[sort]}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {(Object.keys(sortLabels) as PaperSort[]).map((key) => (
                  <SelectItem key={key} value={key}>
                    {sortLabels[key]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <Tabs
            value={layout}
            onValueChange={(value) => {
              if (value === "graph") ui.stopPicking();
              void savePaperPreferences((p) => ({
                ...p,
                layout: value as "card" | "table" | "graph",
              }));
            }}
          >
            <TabsList aria-label="显示方式">
              <TabsTrigger value="table" aria-label="表格" title="表格">
                <Table2 />
              </TabsTrigger>
              <TabsTrigger value="card" aria-label="卡片" title="卡片">
                <LayoutGrid />
              </TabsTrigger>
              <TabsTrigger value="graph" aria-label="图谱" title="图谱">
                <Network />
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </div>
      )}
      <TaskSlot placement="library" />
    </header>
  );
}
