import type { RankSnapshot } from "./journal-rank";
import { readingTone, tone } from "../tone";
import { memo } from "react";
import { paperColors } from "./model";
import type { PaperLibraryPreferences } from "@neoread/core";
import { PaperMenuItems, type PaperMenuActions } from "./PaperMenu";
import type { TableColumn } from "./columns";

import { Badge } from "@neoread/ui/components/badge";

import {
  ChevronRight,
  Paperclip,
  MoreHorizontal,
  Star,
  StickyNote,
  Highlighter,
  CircleHelp,
} from "lucide-react";

import type { Document, PaperColumn, Processing } from "@neoread/core";
import { Button } from "@neoread/ui/components/button";
import { Checkbox } from "@neoread/ui/components/checkbox";

import { TableCell } from "@neoread/ui/components/table";

import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from "@neoread/ui/components/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@neoread/ui/components/dropdown-menu";

import { displayTitleTranslation } from "../library";

import {
  authorsShort,
  paperYear,
  publicationDate,
  paperProgress,
  fileSize,
  relativeTime,
  wasOpened,
} from "./format";
import { PaperByline, PaperVenue } from "./PaperVenue";
import { statusLabels } from "./model";

import { JournalRankBadges } from "./JournalRankBadges";

import { useAttachmentDrop } from "./attachment-drop";
import { toggleAttachments, useAttachments } from "./attachments";

import { ProcessingMonitor } from "../ProcessingStatus";
import { PaperCard } from "./PaperCard";
import { usePaperDrag } from "./usePaperDrag";
export const PaperRow = memo(function PaperRow({
  doc,
  job,
  selected,
  picking,
  picked,
  colorCategories,
  journalRankConfig,
  columns,
  card,
  showAuthors,
  showBilingualTitles,
  fillTableSpace,
  events,
  actions,
  menuSelection,
  expanded,
}: {
  doc: Document;
  job?: Processing;
  selected: boolean;
  picking: boolean;
  picked: boolean;
  colorCategories: PaperLibraryPreferences["colorCategories"];
  journalRankConfig: RankSnapshot | null;
  /** Table columns; the row renders as a list row without them. */
  columns?: TableColumn[];
  /** Render as a cover card in the paper grid. */
  card: boolean;
  showAuthors: boolean;
  showBilingualTitles: boolean;
  fillTableSpace: boolean;
  events: {
    onSettings: () => void;
    dragIds: (id: string) => string[];
    onActivate: (
      doc: Document,
      e: React.MouseEvent | React.KeyboardEvent,
    ) => void;
    onOpen: (doc: Document) => void;
    onFilterTag: (tag: string) => void;
  };
  actions: PaperMenuActions;
  menuSelection?: Document[];
  expanded: boolean;
}) {
  const colors = paperColors(doc, colorCategories);
  const docs = menuSelection ?? [doc];
  const upload = useAttachments((s) => s.uploads[doc.id]);
  const cached = useAttachments((s) => s.items[doc.id]);
  const hasAttachments =
    (doc.attachmentCount || 0) > 0 || !!cached?.length || !!upload;
  const drop = useAttachmentDrop(doc, expanded && !picking && hasAttachments);
  const disclosure = !picking && !card && hasAttachments && (
    <Button
      size="icon-xs"
      variant="ghost"
      className="paper-attachment-toggle"
      data-row-action
      aria-label={`${expanded ? "收起" : "展开"} ${doc.title} 的附件`}
      aria-expanded={expanded}
      onClick={(event) => {
        event.stopPropagation();
        toggleAttachments(doc.id);
      }}
    >
      <ChevronRight className={expanded ? "rotate-90" : undefined} />
    </Button>
  );
  const authors = showAuthors ? authorsShort(doc) : "";
  const authorLine = authors && (
    <p className="paper-row-byline" title={authors}>
      {authors}
    </p>
  );
  const drag = usePaperDrag(doc.title, () => events.dragIds(doc.id));
  const percent = paperProgress(doc.percentage);
  const check = picking && (
    <span className="paper-row-check" data-row-action>
      <Checkbox
        checked={picked}
        aria-label={`选择 ${doc.title}`}
        onCheckedChange={() => events.onActivate(doc, {} as React.MouseEvent)}
      />
    </span>
  );
  const title = (
    <p className="paper-row-title" title={doc.title}>
      <span className="paper-row-title-text">
        {colors.length > 0 && (
          <span
            className="paper-row-colors"
            role="img"
            aria-label={colors.map((c) => c.name).join("、")}
            title={colors.map((c) => c.name).join("、")}
          >
            {colors.map((c) => (
              <span
                key={c.name}
                className="color-dot"
                style={{ background: c.color }}
              />
            ))}
          </span>
        )}
        {doc.favorite && (
          <Star
            {...tone("attention")}
            className="mr-1 inline size-3 fill-current"
          />
        )}
        {doc.title}
      </span>
      {disclosure}
    </p>
  );
  const translated =
    showBilingualTitles && (!columns || columns.includes("title"))
      ? displayTitleTranslation(doc)
      : undefined;
  const translationLine = translated && (
    <p className="library-title-translation truncate" title={translated}>
      {translated}
    </p>
  );
  const dropHint = drop.armed && (
    <span className="paper-attachment-drop-hint" role="status">
      <Paperclip />
      松开以添加为论文附件
    </span>
  );
  const status = (
    <span
      className="paper-row-status tone-soft"
      {...tone(readingTone[doc.readingStatus])}
    >
      {doc.readingStatus === "reading" && percent > 0
        ? `${percent}%`
        : statusLabels[doc.readingStatus]}
    </span>
  );
  const counts = (
    <>
      {!columns && (
        <ProcessingMonitor
          placement="row"
          job={job}
          title={doc.title}
          onSettings={events.onSettings}
        />
      )}
      {doc.noteCount > 0 && (
        <span title={`${doc.noteCount} 条批注`}>
          <StickyNote className="size-3" />
          {doc.noteCount}
        </span>
      )}
      {doc.openQuestionCount > 0 && (
        <span title={`${doc.openQuestionCount} 个问题待回答`}>
          <CircleHelp className="size-3" />
          {doc.openQuestionCount}
        </span>
      )}
      {doc.highlightCount > 0 && (
        <span title={`${doc.highlightCount} 处划线`}>
          <Highlighter className="size-3" />
          {doc.highlightCount}
        </span>
      )}
    </>
  );
  const more = (
    <span data-row-action>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost"
              className="paper-row-more"
              aria-label={`${doc.title} 的更多操作`}
            />
          }
        >
          <MoreHorizontal />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-52">
          <PaperMenuItems kind="dropdown" docs={docs} actions={actions} />
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  );
  const cell = (column: PaperColumn) => {
    switch (column) {
      case "authors":
        return authorsShort(doc, 2);
      case "year":
        return paperYear(doc.metadata);
      case "published":
        return (
          publicationDate(doc.metadata.date)?.label || doc.metadata.date || "—"
        );
      case "progress":
        return `${percent}%`;
      case "size":
        return fileSize(doc.size);
      case "doi":
        return doc.metadata.doi || "—";
      case "arxiv":
        return doc.metadata.arxiv || "—";
      case "tags":
        return doc.tags.length ? (
          <div className="paper-table-tags" title={doc.tags.join("、")}>
            {doc.tags.map((tag) => (
              <Badge
                key={tag}
                variant="secondary"
                render={<button type="button" />}
                data-row-action
                className="max-w-28 shrink-0 cursor-pointer hover:bg-secondary/80 motion-safe:active:scale-95"
                aria-label={`按 AND 筛选标签 ${tag}`}
                title={`加入 AND 筛选：${tag}`}
                onClick={(event) => {
                  event.stopPropagation();
                  events.onFilterTag(tag);
                }}
                onKeyDown={(event) => event.stopPropagation()}
              >
                <span className="truncate">#{tag}</span>
              </Badge>
            ))}
          </div>
        ) : (
          "—"
        );
      case "venue":
        return <PaperVenue metadata={doc.metadata} />;
      case "added":
        return new Date(doc.createdAt).toLocaleDateString("zh-CN");
      case "opened":
        return wasOpened(doc) ? relativeTime(doc.lastOpenedAt) : "未打开";
      case "notes":
        return <span className="paper-row-meta">{counts}</span>;
      case "remark":
        return (
          <span title={doc.metadata.remark}>{doc.metadata.remark || "—"}</span>
        );
      case "status":
        return status;
    }
  };
  return (
    <ContextMenu>
      <ContextMenuTrigger
        render={columns ? <tr /> : <article />}
        role={columns ? undefined : "listitem"}
        className={
          columns ? "paper-table-row" : card ? "paper-card" : "paper-row"
        }
        data-paper-id={doc.id}
        data-attachment-drop={drop.armed || undefined}
        onDragEnter={drop.onDragEnter}
        onDragOver={drop.onDragOver}
        onDragLeave={drop.onDragLeave}
        onDrop={drop.onDrop}
        data-selected={selected || undefined}
        data-picked={picked || undefined}
        tabIndex={0}
        draggable
        aria-label={
          translated ? `${doc.title}，译名：${translated}` : doc.title
        }
        {...drag}
        onClick={(e) => {
          // The second click of a double click opens instead.
          if (
            e.detail > 1 ||
            (e.target as Element).closest("[data-row-action]")
          )
            return;
          events.onActivate(doc, e);
        }}
        onDoubleClick={(e) => {
          if ((e.target as Element).closest("[data-row-action]")) return;
          if (!picking) events.onOpen(doc);
        }}
        onKeyDown={(e) => {
          if (
            e.target !== e.currentTarget &&
            !(e.target as Element).closest("[data-paper-venue]")
          )
            return;
          if (
            !picking &&
            !card &&
            hasAttachments &&
            (e.key === "ArrowRight" || e.key === "ArrowLeft")
          ) {
            e.preventDefault();
            e.stopPropagation();
            toggleAttachments(doc.id, e.key === "ArrowRight");
          }
          if (e.key === "Enter") {
            e.preventDefault();
            if (picking) events.onActivate(doc, e);
            else events.onOpen(doc);
          }
          if (e.key === " ") {
            e.preventDefault();
            events.onActivate(doc, e);
          }
        }}
      >
        {columns ? (
          <>
            {picking && <TableCell className="w-8">{check}</TableCell>}
            {columns.map((column) =>
              column === "title" ? (
                <TableCell
                  key="title"
                  data-column="title"
                  className="paper-table-title"
                >
                  <div className="paper-table-title-stack">
                    <div className="paper-table-title-content">
                      {title}
                      <ProcessingMonitor
                        placement="row"
                        job={job}
                        title={doc.title}
                        onSettings={events.onSettings}
                      />
                    </div>
                    {translationLine}
                    {authorLine}
                    <JournalRankBadges
                      id={doc.id}
                      venue={doc.metadata.venue || ""}
                      venueShort={doc.metadata.venueShort}
                      config={journalRankConfig}
                    />
                  </div>
                </TableCell>
              ) : (
                <TableCell
                  key={column}
                  data-column={column}
                  title={
                    column === "doi"
                      ? doc.metadata.doi
                      : column === "arxiv"
                        ? doc.metadata.arxiv
                        : column === "added"
                          ? new Date(doc.createdAt).toLocaleString("zh-CN")
                          : column === "opened" && wasOpened(doc)
                            ? new Date(doc.lastOpenedAt).toLocaleString("zh-CN")
                            : undefined
                  }
                >
                  {column === columns[0] && !columns.includes("title") && (
                    <>{disclosure}</>
                  )}
                  {cell(column)}
                </TableCell>
              ),
            )}
            {fillTableSpace && (
              <TableCell aria-hidden="true" style={{ padding: 0 }} />
            )}
            <TableCell className="w-8">
              {dropHint}
              {more}
            </TableCell>
          </>
        ) : card ? (
          <>
            {dropHint}
            {check}
            <PaperCard
              doc={doc}
              job={job}
              title={title}
              translationLine={translationLine}
              authorLine={authorLine}
              percent={percent}
              onSettings={events.onSettings}
            />
          </>
        ) : (
          <>
            {dropHint}
            {check}
            <div className="paper-row-main">
              {title}
              {translationLine}
              <PaperByline doc={doc} showAuthors={showAuthors} />
              <JournalRankBadges
                id={doc.id}
                venue={doc.metadata.venue || ""}
                venueShort={doc.metadata.venueShort}
                config={journalRankConfig}
              />
            </div>
            <div className="paper-row-meta">
              {counts}
              {status}
            </div>
            {more}
          </>
        )}
      </ContextMenuTrigger>
      <ContextMenuContent className="w-52">
        <PaperMenuItems kind="context" docs={docs} actions={actions} />
      </ContextMenuContent>
    </ContextMenu>
  );
});
