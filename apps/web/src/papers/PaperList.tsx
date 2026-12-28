import { tone } from "../tone";
import { useStableHandlers } from "../translation/useStableHandlers";
import { usePaperColumns } from "./PaperColumns";

import type { TableColumn } from "./columns";
import { PaperTagFilterButton } from "./PaperTagFilter";

import { Fragment, Suspense, lazy, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Library, Merge, Search } from "lucide-react";
import { Spinner } from "@neoread/ui/components/spinner";

import type {
  Document,
  JournalRankConfig,
  PaperSort,
  Processing,
} from "@neoread/core";
import { Button } from "@neoread/ui/components/button";

import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@neoread/ui/components/table";

import { useReaderStore } from "../store";

import { useCardZoom } from "../useCardZoom";

import { savePaperPreferences } from "./actions";

import {
  columnLabels,
  columnSort,
  descendingSorts,
  duplicateGroups,
  pairKey,
  tagKey,
} from "./model";
import { usePaperUI } from "./state";

import { useClickIntent } from "../DetailSheet";

import { type PaperMenuActions } from "./PaperMenu";

import { AttachmentRows } from "./AttachmentRows";

import { useAttachments } from "./attachments";

import type { Dispatch, SetStateAction } from "react";
import type { PaperLibraryPreferences } from "@neoread/core";
import { useColumnWidths } from "./useColumnWidths";
import { usePaperKeyboard } from "./usePaperKeyboard";
import { PaperRow } from "./PaperRow";
const PaperGraph = lazy(() => import("./PaperGraph"));
export function PaperList({
  prefs,
  table,
  graph,
  visible,
  documents,
  loading,
  pickedDocs,
  ui,
  visibleIds,
  selected,
  jobs,
  onSettings,
  journalRankConfig,
  openDocument,
  actions,
  setMerging,
  sort,
  reverse,
  trash,
}: {
  prefs: PaperLibraryPreferences;
  table: boolean;
  graph: boolean;
  visible: Document[];
  documents: Document[];
  loading: boolean;
  pickedDocs: Document[];
  ui: ReturnType<typeof usePaperUI.getState>;
  visibleIds: string[];
  selected: Document | undefined;
  jobs: Map<string, Processing>;
  onSettings: (() => void) | undefined;
  journalRankConfig: JournalRankConfig | null;
  openDocument: (doc: Document) => void;
  actions: PaperMenuActions;
  setMerging: Dispatch<SetStateAction<Document[] | null>>;
  sort: PaperSort;
  reverse: boolean;
  trash: Document[];
}) {
  const { view, selectedId, picking, picked, query, tagFilter } = ui;
  const columnControls = usePaperColumns(prefs);
  const listRef = useRef<HTMLDivElement>(null);
  const expandedAttachments = useAttachments((s) => s.expanded);
  const showAuthors = prefs.showAuthors !== false;
  const showBilingualTitles = useReaderStore(
    (state) => state.libraryPreferences.showBilingualTitles === true,
  );
  const cardScale = prefs.cardScale || 1;
  const [listPane, setListPane] = useState<HTMLElement | null>(null);
  useCardZoom(
    listPane,
    !table && !graph && view !== "duplicates" && view !== "trash",
    cardScale,
    (next) => void savePaperPreferences((p) => ({ ...p, cardScale: next })),
  );
  const sortBy = (next: PaperSort) =>
    void savePaperPreferences((p) => ({
      ...p,
      sort: next,
      sortReverse: (p.sort || "opened") === next ? !p.sortReverse : false,
    }));
  const groups = useMemo(() => {
    if (view !== "duplicates") return [];
    const shown = new Set(visible.map((d) => d.id));
    return duplicateGroups(documents, prefs.notDuplicates)
      .map((group) => group.filter((d) => shown.has(d.id)))
      .filter((group) => group.length > 0);
  }, [view, visible, documents, prefs.notDuplicates]);
  const clickIntent = useClickIntent(selectedId);
  const { columnWidths, fillTableSpace, nudgeColumn, resizeColumn } =
    useColumnWidths({
      columnControls,
      listRef,
      loading,
      table,
      prefs,
      picking,
    });
  const { focusRow, onListKey } = usePaperKeyboard({
    listRef,
    graph,
    ui,
    visibleIds,
    picking,
    prefs,
    pickedDocs,
    selected,
    selectedId,
  });
  const EmptyIcon = documents.length ? Search : Library;
  const emptyState = (
    <div className="empty-state">
      <span
        {...tone(documents.length ? "discovery" : "library")}
        className="tone-soft grid size-10 place-items-center rounded-xl"
      >
        <EmptyIcon aria-hidden className="size-5" />
      </span>
      <h2>{documents.length ? "没有符合条件的论文" : "暂无论文"}</h2>
      {documents.length > 0 &&
        (query || view !== "all" || tagFilter.tags.length > 0) && (
          <Button
            variant="outline"
            onClick={() => {
              ui.setQuery("");
              ui.setView("all");
              ui.setTagFilter({ ...tagFilter, tags: [] });
            }}
          >
            显示全部论文
          </Button>
        )}
    </div>
  );
  const rowEvents = useStableHandlers({
    onActivate: (doc: Document, e: React.MouseEvent | React.KeyboardEvent) => {
      if (picking || e.metaKey || e.ctrlKey || e.shiftKey)
        ui.togglePick(doc.id, e.shiftKey, visibleIds);
      else if (e.detail > 0) {
        // A click waits out the double-click window; an open sheet
        // switches to the paper at once, as a double click opens it anyway.
        if (selectedId && selectedId !== doc.id) {
          useAttachments.setState({ selected: null });
          ui.select(doc.id);
        } else
          clickIntent.defer(doc.id, () => {
            useAttachments.setState({ selected: null });
            ui.select(selectedId === doc.id ? null : doc.id);
          });
      } else {
        useAttachments.setState({ selected: null });
        ui.select(selectedId === doc.id ? null : doc.id);
      }
    },
    onOpen: (doc: Document) => {
      clickIntent.cancel();
      openDocument(doc);
    },
    onFilterTag: (tag: string) =>
      ui.setTagFilter({
        match: "all",
        tags: tagFilter.tags.some((item) => tagKey(item) === tagKey(tag))
          ? tagFilter.tags
          : [...tagFilter.tags, tag],
      }),
    onSettings: () => onSettings?.(),
    dragIds: (id: string) => (picked.has(id) ? [...picked] : [id]),
  });
  const renderRow = (
    doc: Document,
    tableColumns?: TableColumn[],
    card = false,
  ) => (
    <Fragment key={doc.id}>
      <PaperRow
        columns={tableColumns}
        card={card}
        showAuthors={showAuthors}
        showBilingualTitles={showBilingualTitles}
        fillTableSpace={fillTableSpace}
        expanded={expandedAttachments.has(doc.id)}
        doc={doc}
        job={jobs.get(doc.id)}
        selected={
          !picking && (selectedId === doc.id || clickIntent.pending === doc.id)
        }
        picking={picking}
        picked={picked.has(doc.id)}
        colorCategories={prefs.colorCategories}
        journalRankConfig={journalRankConfig}
        events={rowEvents}
        menuSelection={picking && picked.has(doc.id) ? pickedDocs : undefined}
        actions={actions}
      />
      {!picking && !card && expandedAttachments.has(doc.id) && (
        <AttachmentRows
          doc={doc}
          colSpan={
            tableColumns
              ? tableColumns.length + 1 + (fillTableSpace ? 1 : 0)
              : undefined
          }
          openDocument={openDocument}
        />
      )}
    </Fragment>
  );
  return (
    <section
      className="paper-list-pane"
      ref={setListPane}
      style={{ "--card-scale": cardScale } as React.CSSProperties}
      aria-label={graph ? "论文图谱" : "论文列表"}
      onKeyDown={onListKey}
    >
      {loading ? (
        <div className="empty-state">
          <Spinner className="text-muted-foreground" />
        </div>
      ) : graph ? (
        <Suspense fallback={<div className="empty-state">正在加载图谱…</div>}>
          <PaperGraph
            documents={visible}
            selectedId={selectedId}
            showBilingualTitles={showBilingualTitles}
            onSelect={(doc) => {
              useAttachments.setState({ selected: null });
              ui.select(doc.id);
            }}
            onOpen={openDocument}
          />
        </Suspense>
      ) : visible.length || table ? (
        view === "duplicates" ? (
          <div className="paper-list" ref={listRef}>
            {groups.map((group) => (
              <section
                key={group[0].id}
                className="paper-duplicate-group"
                aria-label={`${group.length} 个版本`}
              >
                <header className="paper-duplicate-head">
                  <span>{group.length} 个版本</span>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() =>
                      void savePaperPreferences((p) => ({
                        ...p,
                        notDuplicates: [
                          ...new Set([
                            ...(p.notDuplicates || []),
                            ...group.flatMap((a, x) =>
                              group
                                .slice(x + 1)
                                .map((b) => pairKey(a.id, b.id)),
                            ),
                          ]),
                        ],
                      }))
                    }
                  >
                    不是重复
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={group.length < 2}
                    onClick={() => setMerging(group)}
                  >
                    <Merge />
                    合并…
                  </Button>
                </header>
                <div role="list">{group.map((doc) => renderRow(doc))}</div>
              </section>
            ))}
          </div>
        ) : table ? (
          <div className="paper-list paper-table" ref={listRef}>
            <Table {...columnControls.target()} style={{ width: "100%" }}>
              <caption className="sr-only">文献库</caption>
              <TableHeader>
                <TableRow>
                  {picking && <TableHead className="w-8" />}
                  {columnControls.visible.map((c, i, order) => {
                    const left = order.slice(0, i + 1);
                    const right = order.slice(i + 1);
                    const sortKey = columnSort[c];
                    const active = sort === sortKey;
                    const descending = descendingSorts.has(sort) !== reverse;
                    const Arrow = descending ? ArrowDown : ArrowUp;
                    return (
                      <TableHead
                        key={c}
                        scope="col"
                        data-column={c}
                        style={{ width: columnWidths[c] }}
                        aria-sort={
                          active
                            ? descending
                              ? "descending"
                              : "ascending"
                            : undefined
                        }
                      >
                        <div className="paper-column-heading">
                          {c === "tags" ? (
                            <PaperTagFilterButton
                              documents={documents}
                              jobs={jobs}
                              trash={trash}
                              onLocate={(doc, trashed) => {
                                ui.stopPicking();
                                useAttachments.setState({
                                  selected: null,
                                });
                                if (trashed) ui.setView("trash");
                                else if (!visibleIds.includes(doc.id)) {
                                  ui.setView("all");
                                  ui.setQuery("");
                                  ui.setTagFilter({
                                    ...tagFilter,
                                    tags: [],
                                  });
                                }
                                ui.select(doc.id);
                                if (!trashed) focusRow(doc.id);
                              }}
                              trigger={columnControls.handle(c)}
                            />
                          ) : (
                            columnControls.handle(
                              c,
                              <>
                                <span className="shrink-0 whitespace-nowrap">
                                  {c === "title" ? "标题" : columnLabels[c]}
                                </span>
                                {sortKey && (
                                  <Arrow
                                    className={active ? undefined : "invisible"}
                                    aria-hidden="true"
                                  />
                                )}
                              </>,
                              sortKey ? () => sortBy(sortKey) : undefined,
                            )
                          )}
                        </div>
                        <span
                          role="separator"
                          aria-orientation="vertical"
                          aria-label={`调整${c === "title" ? "标题" : columnLabels[c]}列宽度`}
                          tabIndex={0}
                          className="paper-column-resizer"
                          onPointerDown={(e) => resizeColumn(e, left, right)}
                          onKeyDown={(e) => nudgeColumn(e, left, right)}
                        />
                      </TableHead>
                    );
                  })}
                  {fillTableSpace && (
                    <TableHead aria-hidden="true" style={{ padding: 0 }} />
                  )}
                  <TableHead className="w-8" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {visible.map((doc) => renderRow(doc, columnControls.visible))}
                {!visible.length && (
                  <TableRow>
                    <TableCell
                      colSpan={
                        columnControls.visible.length +
                        1 +
                        (fillTableSpace ? 1 : 0) +
                        (picking ? 1 : 0)
                      }
                    >
                      {emptyState}
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>
        ) : (
          <div
            className="paper-grid"
            data-bilingual-titles={showBilingualTitles || undefined}
            ref={listRef}
            role="list"
          >
            {visible.map((doc) => renderRow(doc, undefined, true))}
          </div>
        )
      ) : (
        emptyState
      )}
    </section>
  );
}
