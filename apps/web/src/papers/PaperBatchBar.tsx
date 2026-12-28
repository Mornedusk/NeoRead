import { useLibraryIndex } from "./library-index";
import {
  FileDown,
  FolderMinus,
  FolderPlus,
  Tag,
  Star,
  Quote,
  Trash2,
} from "lucide-react";

import type { Document } from "@neoread/core";
import { Button } from "@neoread/ui/components/button";
import { Checkbox } from "@neoread/ui/components/checkbox";

import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@neoread/ui/components/dropdown-menu";

import {
  addToCategory,
  removeFromCategory,
  toggleTagFor,
  setStarred,
} from "./actions";

import { hasTag } from "./model";
import { usePaperUI } from "./state";

import { toast } from "sonner";
import type { OpenBatch } from "../paper-open";
import { type PaperMenuActions } from "./PaperMenu";

import { exportCitations } from "./CitationMenu";

import type { Dispatch, SetStateAction } from "react";
export function PaperBatchBar({
  pickedDocs,
  visible,
  ui,
  visibleIds,
  openDocuments,
  setExportDocuments,
  actions,
  category,
  tags,
  trashPapers,
}: {
  pickedDocs: Document[];
  visible: Document[];
  ui: ReturnType<typeof usePaperUI.getState>;
  visibleIds: string[];
  openDocuments?: OpenBatch;
  setExportDocuments: Dispatch<SetStateAction<Document[] | null>>;
  actions: PaperMenuActions;
  category: string;
  tags: string[];
  trashPapers: (
    docs: Document[],
    exitPicking: boolean,
  ) => Promise<{ deleted: string[]; failed: string[] }>;
}) {
  const { nodes } = useLibraryIndex().folders;
  const { picked } = ui;
  const pickedById = new Map(pickedDocs.map((doc) => [doc.id, doc]));
  const allPicked =
    visible.length > 0 && visible.every((d) => picked.has(d.id));
  return (
    <div className="paper-batch-bar" role="toolbar" aria-label="批量操作">
      <label className="flex items-center gap-2 text-sm">
        <Checkbox
          checked={allPicked}
          indeterminate={picked.size > 0 && !allPicked}
          onCheckedChange={() =>
            allPicked
              ? ui.setPicked(
                  [...picked].filter((id) => !visibleIds.includes(id)),
                )
              : ui.setPicked([...picked, ...visibleIds])
          }
        />
        全选
      </label>
      <span className="text-sm text-muted-foreground" role="status">
        已选 {picked.size} 篇
      </span>
      <div className="ml-auto flex items-center gap-1">
        {openDocuments && (
          <Button
            size="sm"
            variant="outline"
            disabled={!pickedDocs.length}
            onClick={async () => {
              try {
                const result = await openDocuments(pickedDocs);
                if (result.status === "superseded") return;
                if (result.skipped.length)
                  toast.info(
                    `已打开 ${result.opened.length} 篇，跳过 ${result.skipped.length} 篇未就绪或已移除的文献`,
                  );
                const current = usePaperUI.getState();
                if (!current.picking) return;
                const opened = new Set(result.opened);
                const remaining = [...current.picked].filter(
                  (id) => !opened.has(id),
                );
                if (remaining.length) current.setPicked(remaining);
                else current.stopPicking();
              } catch (error) {
                toast.error((error as Error).message);
              }
            }}
          >
            在标签页中打开
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          disabled={!pickedDocs.length}
          onClick={() =>
            setExportDocuments(
              [...picked].flatMap((id) => {
                const doc = pickedById.get(id);
                return doc ? [doc] : [];
              }),
            )
          }
        >
          <FileDown />
          导出
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button size="sm" variant="ghost" disabled={!pickedDocs.length} />
            }
          >
            <FolderPlus />
            分类
          </DropdownMenuTrigger>
          <DropdownMenuContent className="max-h-80 w-48">
            {nodes.map((node) => (
              <DropdownMenuItem
                key={node.name}
                onClick={() => void addToCategory(pickedDocs, node.name)}
              >
                <span
                  className="truncate"
                  style={{ paddingLeft: node.depth * 12 }}
                >
                  {node.label}
                </span>
              </DropdownMenuItem>
            ))}
            {nodes.length > 0 && <DropdownMenuSeparator />}
            <DropdownMenuItem onClick={() => actions.newCategory(pickedDocs)}>
              <FolderPlus />
              新建分类并放入…
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        {category && (
          <Button
            size="sm"
            variant="ghost"
            disabled={!pickedDocs.length}
            onClick={() => void removeFromCategory(pickedDocs, category)}
          >
            <FolderMinus />
            移出当前分类
          </Button>
        )}
        <Button
          size="icon-sm"
          aria-label="星标"
          title="星标"
          variant="ghost"
          disabled={!pickedDocs.length}
          onClick={() =>
            void setStarred(pickedDocs, !pickedDocs.every((d) => d.favorite))
          }
        >
          <Star />
        </Button>
        <Button
          size="icon-sm"
          aria-label="导出引用"
          title="导出引用"
          variant="ghost"
          disabled={!pickedDocs.length}
          onClick={() =>
            exportCitations(pickedDocs, `${pickedDocs.length} 篇论文`)
          }
        >
          <Quote />
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                size="icon-sm"
                aria-label="标签"
                title="标签"
                variant="ghost"
                disabled={!pickedDocs.length}
              />
            }
          >
            <Tag />
          </DropdownMenuTrigger>
          <DropdownMenuContent className="max-h-80 w-48">
            {tags.map((tag) => (
              <DropdownMenuCheckboxItem
                key={tag}
                checked={pickedDocs.every((d) => hasTag(d, tag))}
                onCheckedChange={() => void toggleTagFor(pickedDocs, tag)}
              >
                <span className="truncate">#{tag}</span>
              </DropdownMenuCheckboxItem>
            ))}
            {tags.length > 0 && <DropdownMenuSeparator />}
            <DropdownMenuItem onClick={() => actions.newTag(pickedDocs)}>
              <Tag />
              新标签…
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <Button
          size="icon-sm"
          aria-label="移到回收站"
          title="移到回收站"
          variant="destructive-ghost"
          disabled={!pickedDocs.length}
          onClick={() => void trashPapers(pickedDocs, true)}
        >
          <Trash2 />
        </Button>
      </div>
    </div>
  );
}
