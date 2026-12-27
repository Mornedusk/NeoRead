import { Suspense, lazy } from "react";

import type { Document } from "@neoread/core";

import { createCategory, addTags, savePaperPreferences } from "./actions";

import { hasTag, saveSmartCategory } from "./model";
import { usePaperUI } from "./state";

import { LazyExportDocumentDialog } from "../LazyExportDocumentDialog";

import { CategoryDialog } from "./CategoryDialog";
import { CitationDialog } from "./CitationDialog";
import { MergeDialog } from "./MergeDialog";
import { SmartCategoryDialog } from "./SmartCategoryDialog";

import { useAttachments, uploadAttachments } from "./attachments";

import type { Dispatch, SetStateAction, RefObject } from "react";
import type { SmartCategory } from "@neoread/core";
const AttachmentPreview = lazy(() => import("./AttachmentPreview"));
export function PaperDialogs({
  exportDocuments,
  setExportDocuments,
  documents,
  ui,
  tagging,
  tags,
  setTagging,
  smart,
  merging,
  setMerging,
  attachmentPicker,
  attachmentTarget,
}: {
  exportDocuments: Document[] | null;
  setExportDocuments: Dispatch<SetStateAction<Document[] | null>>;
  documents: Document[];
  ui: ReturnType<typeof usePaperUI.getState>;
  tagging: string[] | null;
  tags: string[];
  setTagging: Dispatch<SetStateAction<string[] | null>>;
  smart: SmartCategory[];
  merging: Document[] | null;
  setMerging: Dispatch<SetStateAction<Document[] | null>>;
  attachmentPicker: RefObject<HTMLInputElement | null>;
  attachmentTarget: RefObject<Document | null>;
}) {
  const { exporting, tagFilter, naming } = ui;
  const preview = useAttachments((s) => s.preview);
  return (
    <>
      {exportDocuments && (
        <LazyExportDocumentDialog
          key={exportDocuments.map((doc) => doc.id).join()}
          documents={exportDocuments}
          onClose={() => setExportDocuments(null)}
        />
      )}
      {exporting && (
        <CitationDialog
          docs={documents.filter((d) => exporting.ids.includes(d.id))}
          title={exporting.title}
          onClose={() => ui.setExporting(null)}
          onEdit={(doc) => {
            ui.setExporting(null);
            ui.stopPicking();
            ui.setView("all");
            ui.setQuery("");
            ui.setTagFilter({ ...tagFilter, tags: [] });
            ui.select(doc.id);
          }}
        />
      )}
      {tagging && (
        <CategoryDialog
          kind="tag"
          count={tagging.length}
          suggestions={tags.filter((tag) =>
            documents.some(
              (doc) => tagging.includes(doc.id) && !hasTag(doc, tag),
            ),
          )}
          onClose={() => setTagging(null)}
          onSave={async (names) => {
            await addTags(
              documents.filter((d) => tagging.includes(d.id)),
              names,
            );
            return true;
          }}
        />
      )}
      {ui.smartEditing && (
        <SmartCategoryDialog
          smart={ui.smartEditing}
          isNew={!smart.some((s) => s.id === ui.smartEditing!.id)}
          tags={tags}
          onClose={() => ui.setSmartEditing(null)}
          onSave={(next) => {
            void savePaperPreferences((p) => saveSmartCategory(p, next));
            ui.setView(`smart:${next.id}`);
          }}
        />
      )}
      {merging && (
        <MergeDialog group={merging} onClose={() => setMerging(null)} />
      )}
      {naming && (
        <CategoryDialog
          count={naming.length}
          parent={ui.namingParent}
          onClose={() => ui.setNaming(null)}
          onSave={([name]) =>
            createCategory(
              name,
              documents.filter((d) => naming.includes(d.id)),
              ui.namingParent,
            )
          }
        />
      )}
      <input
        hidden
        type="file"
        multiple
        ref={attachmentPicker}
        aria-label="为论文选择附件"
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files || []);
          event.currentTarget.value = "";
          if (attachmentTarget.current)
            void uploadAttachments(attachmentTarget.current, files);
        }}
      />
      {preview && (
        <Suspense
          fallback={
            <span role="status" className="sr-only">
              正在打开附件预览…
            </span>
          }
        >
          <AttachmentPreview />
        </Suspense>
      )}
    </>
  );
}
