import {
  useRef,
  type HTMLAttributes,
  type MouseEventHandler,
  type ReactNode,
  type Ref,
} from "react";
import { Bookmark, ChevronRight } from "lucide-react";
import type { NavigationEdit } from "@neoread/core";
import type { NavigationItem } from "./navigation-model";
import { Button } from "@neoread/ui/components/button";
import { Input } from "@neoread/ui/components/input";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@neoread/ui/components/collapsible";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@neoread/ui/components/context-menu";

export function NavigationRow({
  item,
  depth,
  children,
  disabled,
  first,
  deleting,
  onDeleteBookmark,
  renaming,
  rename,
  selecting,
  checked,
  followRef,
  className,
  dragHandlers,
  onClick,
  change,
  promote,
  movePrevious,
}: {
  item: NavigationItem;
  depth: number;
  children: ReactNode;
  disabled: boolean;
  first: boolean;
  deleting: boolean;
  onDeleteBookmark: (id: string) => void;
  renaming: boolean;
  rename: (id?: string) => void;
  selecting: boolean;
  checked: boolean;
  followRef?: Ref<HTMLDivElement>;
  className: string;
  dragHandlers: HTMLAttributes<HTMLDivElement>;
  onClick: MouseEventHandler<HTMLButtonElement>;
  change: (patch: NavigationEdit) => void;
  promote: () => void;
  movePrevious: () => void;
}) {
  const renameInput = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const { bookmarkId } = item;
  const readOnly = disabled || item.id.startsWith("page-");
  const hasChildren = !!item.children.length;
  return (
    <Collapsible
      open={!item.collapsed}
      onOpenChange={(open) => void change({ collapsed: !open })}
    >
      <ContextMenu>
        <ContextMenuTrigger
          render={<div />}
          ref={followRef}
          data-navigation-id={item.id}
          data-branch={hasChildren || undefined}
          className={`navigation-row ${className}`}
          style={{ paddingLeft: 8 + Math.min(depth, 12) * 14 }}
          tabIndex={0}
          aria-label={`${item.kind === "bookmark" ? "书签" : "目录"}：${item.label}`}
          onKeyDown={(event) => {
            if (event.key === "F2" && !readOnly) {
              event.preventDefault();
              rename(item.id);
            }
          }}
          draggable={!readOnly && !renaming}
          {...dragHandlers}
        >
          {renaming ? (
            <Input
              ref={renameInput}
              className="navigation-rename"
              aria-label="目录名称"
              autoFocus
              defaultValue={item.label}
              maxLength={500}
              onCompositionStart={() => {
                composing.current = true;
              }}
              onCompositionEnd={() => {
                composing.current = false;
              }}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (
                  composing.current ||
                  e.nativeEvent.isComposing ||
                  e.nativeEvent.keyCode === 229
                )
                  return;
                const label = e.currentTarget.value;
                if (e.key === "Escape") {
                  e.preventDefault();
                  rename(undefined);
                }
                if (e.key === "Enter" && label.trim()) {
                  e.preventDefault();
                  void change({ label: label.trim() });
                  rename(undefined);
                }
              }}
            />
          ) : (
            <Button
              variant="ghost"
              className="navigation-link"
              title={item.label}
              aria-pressed={selecting ? checked : undefined}
              onClick={onClick}
            >
              {item.kind === "bookmark" && (
                <Bookmark className="size-3 shrink-0" aria-label="书签" />
              )}
              <span className="navigation-label">{item.label}</span>
              <small className="navigation-page">{item.location.page}</small>
            </Button>
          )}
          {hasChildren && !renaming && (
            // Takes the page number's place on hover or keyboard focus.
            <CollapsibleTrigger
              disabled={disabled}
              render={<Button variant="ghost" size="icon-xs" />}
              className="navigation-toggle"
              aria-label={`${item.collapsed ? "展开" : "折叠"} ${item.label}`}
            >
              <ChevronRight className="navigation-chevron" />
            </CollapsibleTrigger>
          )}
        </ContextMenuTrigger>
        <ContextMenuContent finalFocus={() => renameInput.current ?? true}>
          <ContextMenuItem
            disabled={readOnly}
            onClick={() => {
              rename(item.id);
            }}
          >
            重命名
          </ContextMenuItem>
          <ContextMenuItem
            disabled={readOnly || item.label === item.originalLabel}
            onClick={() => void change({ label: item.originalLabel })}
          >
            恢复原名
          </ContextMenuItem>
          <ContextMenuItem
            disabled={readOnly}
            onClick={() =>
              void change({
                kind: item.kind === "bookmark" ? "heading" : "bookmark",
              })
            }
          >
            {item.kind === "bookmark" ? "转为目录项" : "转为书签"}
          </ContextMenuItem>
          <ContextMenuItem
            disabled={readOnly || !item.parentId}
            onClick={() => void promote()}
          >
            提升一级
          </ContextMenuItem>
          <ContextMenuItem disabled={readOnly || first} onClick={movePrevious}>
            移入前一个可用目录
          </ContextMenuItem>
          {bookmarkId && (
            <ContextMenuItem
              variant="destructive"
              disabled={readOnly || deleting}
              onClick={() => onDeleteBookmark(bookmarkId)}
            >
              删除书签
            </ContextMenuItem>
          )}
        </ContextMenuContent>
      </ContextMenu>
      {hasChildren && (
        <CollapsibleContent className="navigation-children">
          {children}
        </CollapsibleContent>
      )}
    </Collapsible>
  );
}
