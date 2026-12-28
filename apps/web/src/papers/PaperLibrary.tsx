import type { OpenBatch } from "../paper-open";
import { useLibraryIndex } from "./library-index";
import { filterByTags } from "../library";
import { useStableHandlers } from "../translation/useStableHandlers";
import { PaperToolbar } from "./PaperToolbar";
import { PaperBatchBar } from "./PaperBatchBar";
import { PaperDialogs } from "./PaperDialogs";
import { PaperList } from "./PaperList";

import { useEffect, useMemo, useRef, useState } from "react";

import { api } from "@neoread/api";
import type {
  Document,
  JournalRankConfig,
  PaperSort,
  Processing,
} from "@neoread/core";

import { useReaderStore } from "../store";
import { TrashView } from "../TrashView";

import { trashWithUndo } from "../library-actions";

import { toast } from "sonner";
import {
  importReference,
  looksLikeReference,
  savePaperPreferences,
} from "./actions";

import {
  filterPapers,
  visibleDuplicateGroups,
  viewLabels,
  type BuiltinView,
} from "./model";
import { usePaperUI } from "./state";
import { PaperDetail } from "./PaperDetail";
import { DetailSheet } from "../DetailSheet";

import { type PaperMenuActions } from "./PaperMenu";

import { copyCitations } from "./CitationMenu";

import { AttachmentDetail } from "./AttachmentRows";

import { useAttachments } from "./attachments";
import { LibraryBatchButton } from "../LibraryBatchButton";

export interface PaperLibraryProps {
  documents: Document[];
  trash: Document[];
  jobs: Map<string, Processing>;
  loading: boolean;
  openDocument: (doc: Document) => void;
  openDocuments?: OpenBatch;
  navOpen: boolean;
  onToggleNav: () => void;
  onSettings?: () => void;
}

export function PaperLibrary({
  documents,
  trash,
  jobs,
  loading,
  openDocument,
  openDocuments,
  navOpen,
  onToggleNav,
  onSettings,
}: PaperLibraryProps) {
  const prefs = useReaderStore((s) => s.libraryPreferences.papers) || {};
  // Default to recent activity, newest first; an import counts as the first open.
  const sort: PaperSort = prefs.sort || "opened";
  const reverse = !!prefs.sortReverse;

  const ui = usePaperUI();
  const { view, query, tagFilter, selectedId, picking, picked } = ui;

  const attachmentPicker = useRef<HTMLInputElement>(null);
  const attachmentTarget = useRef<Document | null>(null);

  const selectedAttachment = useAttachments((s) => s.selected);

  useEffect(() => {
    if (selectedAttachment && selectedAttachment.documentId !== selectedId)
      useAttachments.setState({ selected: null });
  }, [selectedId, selectedAttachment]);
  const index = useLibraryIndex();
  const processingJobs = view === "processing" ? jobs : undefined;
  const result = useMemo(() => {
    const groups =
      view === "duplicates"
        ? visibleDuplicateGroups(index.groups, query, tagFilter)
        : [];
    const members = index.members(view);
    const scope =
      view === "trash" || view === "duplicates"
        ? []
        : filterPapers(
            members ?? documents,
            members ? "all" : view,
            query,
            sort,
            processingJobs ?? new Map(),
            { reverse },
          );
    const visible =
      view === "duplicates" ? groups.flat() : filterByTags(scope, tagFilter);
    return { groups, scope, visible, visibleIds: visible.map((doc) => doc.id) };
  }, [index, documents, view, query, tagFilter, sort, reverse, processingJobs]);
  const { visible, visibleIds } = result;
  const [exportDocuments, setExportDocuments] = useState<Document[] | null>(
    null,
  );
  const [merging, setMerging] = useState<Document[] | null>(null);
  const [tagging, setTagging] = useState<string[] | null>(null);
  const [journalRankConfig, setJournalRankConfig] =
    useState<JournalRankConfig | null>(null);
  useEffect(() => {
    let mounted = true;
    const load = () =>
      void api
        .journalRankConfig()
        .then((value) => {
          if (mounted) setJournalRankConfig(value);
        })
        .catch(() => {});
    load();
    window.addEventListener("neoread:journal-rank-config", load);
    return () => {
      mounted = false;
      window.removeEventListener("neoread:journal-rank-config", load);
    };
  }, []);
  const { tags } = index;
  const layout = prefs.layout ?? "table";
  const table = layout === "table" && view !== "duplicates";
  const graph = layout === "graph" && view !== "duplicates";

  const selected = selectedId ? index.byId.get(selectedId) : undefined;
  const pickedDocs = useMemo(
    () => documents.filter((d) => picked.has(d.id)),
    [documents, picked],
  );

  const category = view.startsWith("folder:") ? view.slice(7) : "";
  const smart = prefs.smartCategories || [];
  const title =
    view === "trash"
      ? "回收站"
      : view.startsWith("tag:")
        ? `#${view.slice(4)}`
        : view.startsWith("smart:")
          ? smart.find((s) => `smart:${s.id}` === view)?.name || "智能标签分类"
          : category.replaceAll("/", " / ") ||
            viewLabels[view as BuiltinView] ||
            "全部论文";
  useEffect(() => {
    // Pasting an arXiv ID, DOI or link anywhere outside a field imports it.
    const paste = (e: ClipboardEvent) => {
      const target = e.target as Element | null;
      if (
        target?.closest?.(
          'input, textarea, [contenteditable="true"], [role="dialog"]',
        )
      )
        return;
      const text = e.clipboardData?.getData("text/plain")?.trim() || "";
      if (!looksLikeReference(text)) return;
      e.preventDefault();
      const id = toast.loading("正在查找并下载论文…");
      void importReference(text)
        .then((doc) => toast.success(`已导入《${doc.title}》`, { id }))
        .catch((error) => toast.error((error as Error).message, { id }));
    };
    window.addEventListener("paste", paste);
    return () => window.removeEventListener("paste", paste);
  }, []);
  useEffect(() => {
    // ⌘⇧C copies the selected papers in the last used citation format.
    const key = (e: KeyboardEvent) => {
      if (
        !(e.metaKey || e.ctrlKey) ||
        !e.shiftKey ||
        e.key.toLowerCase() !== "c" ||
        (e.target as Element | null)?.closest?.("input, textarea")
      )
        return;
      const state = usePaperUI.getState();
      const all = useReaderStore.getState().documents;
      const targets = state.picking
        ? all.filter((d) => state.picked.has(d.id))
        : all.filter((d) => d.id === state.selectedId);
      if (!targets.length) return;
      e.preventDefault();
      void copyCitations(
        targets,
        useReaderStore.getState().libraryPreferences.papers?.citationStyle ||
          "gb7714",
      );
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  useEffect(() => {
    // A paper that left the library (trash, move) cannot stay selected.
    if (
      selectedId &&
      !selected &&
      !(view === "trash" && trash.some((doc) => doc.id === selectedId))
    )
      ui.select(null);
  }, [selectedId, selected, view, trash, ui]);
  const mainRef = useRef<HTMLElement>(null);
  const [libraryBody, setLibraryBody] = useState<HTMLDivElement | null>(null);

  useEffect(() => {
    // Nested menus/dialogs portal into the library too; only empty library
    // space should close the detail panel.
    const main = mainRef.current;
    if (!main || !selectedId) return;
    const away = (e: PointerEvent) => {
      if (
        e.button === 0 &&
        !(e.target as Element).closest(
          '[data-base-ui-portal], [data-paper-id], [data-attachment-row], .detail-sheet, button, a, input, textarea, select, label, [role="button"], [role="separator"], [role="tab"], [contenteditable="true"]',
        )
      )
        ui.select(null);
    };
    main.addEventListener("pointerdown", away);
    return () => main.removeEventListener("pointerdown", away);
  }, [selectedId, ui]);

  const saveDetailWidth = (width: number) =>
    void savePaperPreferences((p) => ({ ...p, detailWidth: width }));
  const trashPapers = async (docs: Document[], exitPicking: boolean) => {
    const result = await trashWithUndo(docs.map((d) => d.id));
    const state = usePaperUI.getState();
    if (exitPicking && !result.failed.length) state.stopPicking();
    else
      state.setPicked(
        [...state.picked].filter((id) => !result.deleted.includes(id)),
      );
    return result;
  };
  const actions = useStableHandlers({
    export: (doc) => setExportDocuments([doc]),
    open: openDocument,
    addAttachment: (doc, kind) => {
      useAttachments.setState({ selected: null });
      ui.select(doc.id);
      if (kind === "file") {
        attachmentTarget.current = doc;
        attachmentPicker.current?.click();
      } else useAttachments.setState({ adding: { doc, kind } });
    },
    trash: (docs) => {
      const state = usePaperUI.getState();
      const selectedBatch =
        state.picking &&
        docs.length > 0 &&
        docs.length === state.picked.size &&
        docs.every((doc) => state.picked.has(doc.id));
      void trashPapers(docs, selectedBatch);
    },
    newCategory: (docs) => ui.setNaming(docs.map((d) => d.id)),
    newTag: (docs) => setTagging(docs.map((d) => d.id)),
  } satisfies PaperMenuActions);

  return (
    <main className="library-main paper-library" ref={mainRef}>
      <PaperToolbar
        navOpen={navOpen}
        onToggleNav={onToggleNav}
        title={title}
        ui={ui}
        visible={visible}
        table={table}
        graph={graph}
        sort={sort}
        layout={layout}
      />
      {view === "trash" ? (
        <div className="library-content">
          <TrashView documents={trash} focusedId={selectedId} />
        </div>
      ) : (
        <div className="paper-library-body" ref={setLibraryBody}>
          <PaperList
            prefs={prefs}
            table={table}
            graph={graph}
            result={result}
            documents={documents}
            loading={loading}
            pickedDocs={pickedDocs}
            ui={ui}
            selected={selected}
            jobs={jobs}
            onSettings={onSettings}
            journalRankConfig={journalRankConfig}
            openDocument={openDocument}
            actions={actions}
            setMerging={setMerging}
            sort={sort}
            reverse={reverse}
            trash={trash}
          />
          {!graph && (
            <LibraryBatchButton
              active={picking}
              disabled={!visible.length && !picking}
              onToggle={() => (picking ? ui.stopPicking() : ui.startPicking())}
            />
          )}
          {picking && (
            <PaperBatchBar
              pickedDocs={pickedDocs}
              visible={visible}
              ui={ui}
              visibleIds={visibleIds}
              openDocuments={openDocuments}
              setExportDocuments={setExportDocuments}
              actions={actions}
              category={category}
              tags={tags}
              trashPapers={trashPapers}
            />
          )}
          <DetailSheet
            open={!!selected && !picking}
            onClose={() => ui.select(null)}
            container={libraryBody}
            label="论文详情"
            width={prefs.detailWidth}
            saveWidth={saveDetailWidth}
          >
            {selected &&
              (selectedAttachment?.documentId === selected.id ? (
                <AttachmentDetail
                  key={selectedAttachment.id}
                  doc={selected}
                  item={selectedAttachment}
                />
              ) : (
                <PaperDetail
                  key={selected.id}
                  doc={selected}
                  actions={actions}
                />
              ))}
          </DetailSheet>
        </div>
      )}
      <PaperDialogs
        exportDocuments={exportDocuments}
        setExportDocuments={setExportDocuments}
        documents={documents}
        ui={ui}
        tagging={tagging}
        tags={tags}
        setTagging={setTagging}
        smart={smart}
        merging={merging}
        setMerging={setMerging}
        attachmentPicker={attachmentPicker}
        attachmentTarget={attachmentTarget}
      />
    </main>
  );
}
