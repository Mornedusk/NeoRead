import { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronsDownUp,
  ChevronsUpDown,
  SquareCheck,
  Trash2,
  X,
} from "lucide-react";
import { NavigationRow } from "./NavigationRow";
import { useNavigationController } from "./navigation-controller";
import type {
  Annotation,
  DocumentLocation,
  DocumentNavigation,
  PDFBlock,
  TOCItem,
} from "@neoread/core";
import { Button } from "@neoread/ui/components/button";
import { ScrollArea } from "@neoread/ui/components/scroll-area";
import { toast } from "sonner";
import {
  buildNavigation,
  flattenTOC,
  moveNavigation,
  topmostNavigation,
  pdfOrder,
  compareOrder,
  type NavigationItem,
} from "./navigation-model";
import { startNavigationStackDrag } from "./navigation-drag-image";

export function NavigationTree({
  documentId,
  outline,
  blocks,
  annotations,
  deleting,
  onDeleteBookmark,
  go,
  location,
  visible: panelVisible = true,
}: {
  documentId: string;
  outline: TOCItem[];
  blocks: PDFBlock[];
  annotations: Annotation[];
  deleting: ReadonlySet<string>;
  onDeleteBookmark: (id: string) => void;
  go: (location: DocumentLocation) => void;
  location?: DocumentLocation;
  visible?: boolean;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const followRow = useRef<HTMLDivElement>(null);
  const project = (state: DocumentNavigation) =>
    buildNavigation(outline, blocks, annotations, state);
  const { state, loaded, error, savePending, load, change } =
    useNavigationController(documentId, project);
  const [renaming, setRenaming] = useState<string>();
  // Entries that move on drop: the grabbed row, or every topmost checked row.
  const [dragging, setDragging] = useState<string[]>();
  // Dim sources only after the native drag snapshot is taken.
  const [lifted, setLifted] = useState(false);
  const liftFrame = useRef(0);
  const dragCleanup = useRef<() => void>(undefined);
  const [dropTarget, setDropTarget] = useState<string>();
  const [selecting, setSelecting] = useState(false);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const selectionToggle = useRef<HTMLButtonElement>(null);
  const anchor = useRef<string | undefined>(undefined);
  const [selected, setSelected] = useState<string>();
  useEffect(() => {
    return () => {
      cancelAnimationFrame(liftFrame.current);
      dragCleanup.current?.();
    };
  }, []);
  const tree = useMemo(
    () => buildNavigation(outline, blocks, annotations, state),
    [outline, blocks, annotations, state],
  );
  const flat = flattenTOC(tree);
  const byId = new Map(flat.map((item) => [item.id, item]));
  const sameSection = (item: NavigationItem) =>
    item.location.page === location?.page;
  const clicked = selected ? byId.get(selected) : undefined;
  const currentOrder = location
    ? pdfOrder(location, blocks, Number.MAX_SAFE_INTEGER)
    : undefined;
  const active =
    clicked && sameSection(clicked)
      ? clicked.id
      : location
        ? flat
            .filter((item) => compareOrder(item.order, currentOrder!) <= 0)
            .at(-1)?.id
        : undefined;
  const disabled = !loaded;
  let followTarget = active;
  let parent = active ? byId.get(active)?.parentId : undefined;
  while (parent) {
    const item = byId.get(parent);
    if (item?.collapsed) followTarget = parent;
    parent = item?.parentId;
  }
  const followPaused =
    !panelVisible ||
    disabled ||
    selecting ||
    !!renaming ||
    !!dragging ||
    savePending;
  useFollowRow(viewport, followRow, active, followTarget, followPaused);
  const branches = flat.filter((item) => item.children.length > 0);
  const allCollapsed =
    branches.length > 0 && branches.every((item) => item.collapsed);
  function toggleAllCollapsed() {
    void change(
      branches.map((item) => item.id),
      { collapsed: !allCollapsed },
    );
  }
  const visible: NavigationItem[] = [];
  function collect(items: NavigationItem[]) {
    for (const item of items) {
      if (!item.id.startsWith("page-")) visible.push(item);
      if (!item.collapsed) collect(item.children);
    }
  }
  collect(tree);
  const selectable = flat.filter((item) => !item.id.startsWith("page-"));
  const allSelected =
    selectable.length > 0 && selectable.every((item) => checked.has(item.id));
  const chosen = flat.filter((item) => checked.has(item.id));
  function selectItem(
    id: string,
    event: { shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean },
  ) {
    if (disabled || id.startsWith("page-")) return;
    setSelecting(true);
    const start = visible.findIndex((item) => item.id === anchor.current);
    const end = visible.findIndex((item) => item.id === id);
    setChecked((old) => {
      if (event.shiftKey && start >= 0 && end >= 0) {
        const next = new Set<string>(event.metaKey || event.ctrlKey ? old : []);
        visible
          .slice(Math.min(start, end), Math.max(start, end) + 1)
          .forEach((item) => next.add(item.id));
        return next;
      }
      const next = new Set(old);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    if (!event.shiftKey || start < 0) anchor.current = id;
  }
  function exitSelection() {
    selectionToggle.current?.focus();
    setSelecting(false);
    setChecked(new Set());
    anchor.current = undefined;
  }
  async function deleteSelected() {
    if (!chosen.length) return;
    if (
      await change(
        chosen.map((item) => item.id),
        { deleted: true },
      )
    )
      exitSelection();
  }
  function endDrag() {
    cancelAnimationFrame(liftFrame.current);
    dragCleanup.current?.();
    dragCleanup.current = undefined;
    setLifted(false);
    setDragging(undefined);
    setDropTarget(undefined);
  }
  function move(ids: readonly string[], parentId: string | null) {
    const reason = moveNavigation(tree, ids, parentId);
    if (reason) toast.error(reason);
    else void change(ids, { parentId });
  }
  function rows(items: NavigationItem[], depth = 0): React.ReactNode {
    return items.map((item) => {
      const { bookmarkId } = item;
      const parent = item.parentId ? byId.get(item.parentId) : undefined;
      const promoteTo = parent?.parentId ?? null;
      const moveError =
        dragging && dropTarget === item.id
          ? moveNavigation(tree, dragging, item.id)
          : null;
      return (
        <NavigationRow
          key={item.id}
          item={item}
          depth={depth}
          className={`${selecting ? (checked.has(item.id) ? "multi-selected" : "") : active === item.id ? "selected" : ""} ${dropTarget === item.id ? (moveError ? "drop-invalid" : "drop-valid") : ""} ${lifted && dragging?.includes(item.id) ? "drag-source" : ""}`}
          followRef={item.id === followTarget ? followRow : undefined}
          first={flat[0]?.id === item.id}
          disabled={disabled}
          renaming={renaming === item.id}
          rename={setRenaming}
          selecting={selecting}
          checked={checked.has(item.id)}
          deleting={!!bookmarkId && deleting.has(bookmarkId)}
          onDeleteBookmark={onDeleteBookmark}
          change={(patch) => void change([item.id], patch)}
          promote={() => move([item.id], promoteTo)}
          movePrevious={() => {
            const previous = flat
              .slice(0, flat.indexOf(item))
              .reverse()
              .find(
                (n) =>
                  n.id !== item.parentId &&
                  !moveNavigation(tree, [item.id], n.id),
              );
            if (previous) void move([item.id], previous.id);
            else toast.info("没有符合原文顺序的上级目录");
          }}
          onClick={(event) => {
            if (selecting || event.shiftKey || event.metaKey || event.ctrlKey) {
              selectItem(item.id, event);
              return;
            }
            anchor.current = item.id;
            setSelected(item.id);
            go(item.location);
          }}
          dragHandlers={{
            onDragStart(event) {
              const ids =
                selecting && checked.has(item.id)
                  ? topmostNavigation(tree, checked)
                  : [item.id];
              setDragging(ids);
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData(
                "application/x-reader-navigation",
                ids.join("\n"),
              );
              if (ids.length > 1 && viewport.current) {
                const moving = new Set(ids);
                const grabbed = event.currentTarget;
                const others = [
                  ...viewport.current.querySelectorAll<HTMLElement>(
                    "[data-navigation-id]",
                  ),
                ].filter(
                  (row) =>
                    row !== grabbed && moving.has(row.dataset.navigationId!),
                );
                dragCleanup.current = startNavigationStackDrag(
                  event.dataTransfer,
                  { x: event.clientX, y: event.clientY },
                  item.label,
                  ids.length,
                  [grabbed, ...others],
                  viewport.current,
                );
              }
              liftFrame.current = requestAnimationFrame(() => setLifted(true));
            },
            onDragEnd: endDrag,
            onDragOver(event) {
              if (!dragging || disabled) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = moveNavigation(
                tree,
                dragging,
                item.id,
              )
                ? "none"
                : "move";
              setDropTarget(item.id);
            },
            onDragLeave: () => setDropTarget(undefined),
            onDrop(event) {
              event.preventDefault();
              event.stopPropagation();
              if (dragging && !disabled) move(dragging, item.id);
              endDrag();
            },
          }}
        >
          {rows(item.children, depth + 1)}
        </NavigationRow>
      );
    });
  }
  return (
    <nav
      className="navigation-tree"
      aria-label="目录与书签"
      aria-busy={savePending}
      onKeyDown={(event) => {
        if (event.key === "Escape" && selecting) {
          event.preventDefault();
          exitSelection();
        }
      }}
    >
      <ScrollArea className="h-full" viewportRef={viewport}>
        <div className="navigation-rows">
          {error && (
            <div role="alert" className="p-2 text-xs">
              {error}
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  load();
                }}
              >
                重新加载
              </Button>
            </div>
          )}
          {rows(tree)}
          {!tree.length && (
            <p className="p-3 text-xs text-muted-foreground">
              {loaded ? "暂无目录" : "正在读取目录…"}
            </p>
          )}
        </div>
      </ScrollArea>
      {!selecting && (
        <div
          className="navigation-collapse-toolbar"
          role="group"
          aria-label="目录展开与折叠"
        >
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={allCollapsed ? "全部展开" : "全部折叠"}
            title={allCollapsed ? "全部展开" : "全部折叠"}
            disabled={disabled || branches.length === 0}
            onClick={toggleAllCollapsed}
          >
            {allCollapsed ? (
              <ChevronsUpDown className="size-4" />
            ) : (
              <ChevronsDownUp className="size-4" />
            )}
          </Button>
        </div>
      )}
      <div
        className={`navigation-selection-toolbar ${selecting ? "is-selecting" : ""}`}
        role="group"
        aria-label="目录多选"
      >
        <Button
          variant="ghost"
          size="icon-sm"
          ref={selectionToggle}
          aria-expanded={selecting}
          aria-label={selecting ? "退出多选" : "多选目录"}
          title={selecting ? "退出多选" : "多选目录"}
          aria-pressed={selecting}
          disabled={disabled}
          onClick={() => (selecting ? exitSelection() : setSelecting(true))}
        >
          <SquareCheck className="size-4" />
        </Button>
        <div
          className="navigation-selection-actions"
          inert={!selecting}
          aria-hidden={!selecting}
        >
          <div className="navigation-selection-actions-inner">
            <Button
              variant="ghost"
              size="sm"
              disabled={disabled || !selectable.length}
              onClick={() =>
                setChecked(
                  allSelected
                    ? new Set()
                    : new Set(selectable.map((item) => item.id)),
                )
              }
            >
              {allSelected ? "取消全选" : "全选"}
            </Button>
            <Button
              variant="destructive-ghost"
              size="icon-sm"
              aria-label="删除所选目录"
              title="删除所选目录"
              disabled={disabled || !chosen.length}
              onClick={() => void deleteSelected()}
            >
              <Trash2 className="size-4" />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="取消多选"
              onClick={exitSelection}
            >
              <X className="size-4" />
            </Button>
          </div>
        </div>
      </div>
    </nav>
  );
}

function useFollowRow(
  viewport: React.RefObject<HTMLDivElement | null>,
  followRow: React.RefObject<HTMLDivElement | null>,
  active: string | undefined,
  followTarget: string | undefined,
  followPaused: boolean,
) {
  useEffect(() => {
    const scroll = viewport.current;
    if (followPaused || !followTarget || !scroll) return;
    const reveal = () => {
      const row = followRow.current;
      const rows = row?.closest(".navigation-rows");
      if (!row || !rows) return;
      // The list padding reserves space for the overlaid tabs and toolbars.
      const padding = getComputedStyle(rows);
      const start = scroll.getBoundingClientRect().top + scroll.clientTop;
      const top = start + (parseFloat(padding.paddingTop) || 0);
      const bottom =
        start + scroll.clientHeight - (parseFloat(padding.paddingBottom) || 0);
      const item = row.getBoundingClientRect();
      if (item.top < top) scroll.scrollTop += item.top - top;
      else if (item.bottom > bottom) scroll.scrollTop += item.bottom - bottom;
    };
    reveal();
    function afterExpand(event: TransitionEvent) {
      if (
        event.propertyName === "height" &&
        event.target instanceof Element &&
        event.target.matches(".navigation-children") &&
        event.target.contains(followRow.current)
      )
        reveal();
    }
    scroll.addEventListener("transitionend", afterExpand);
    return () => scroll.removeEventListener("transitionend", afterExpand);
  }, [active, followTarget, followPaused]);
}
