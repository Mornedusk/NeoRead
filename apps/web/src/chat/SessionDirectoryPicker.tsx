import { useRef, useState } from "react";
import { Check, Folder, FolderPlus, FolderMinus } from "lucide-react";
import { api } from "@neoread/api";
import type { DocumentChatSession } from "@neoread/core";
import { Button } from "@neoread/ui/components/button";
import { Input } from "@neoread/ui/components/input";
import {
  Popover,
  PopoverContent,
  PopoverTitle,
} from "@neoread/ui/components/popover";
import { toast } from "sonner";

type Workspace = Awaited<ReturnType<typeof api.chatWorkspaces>>[number];
type DirectoryPatch = Parameters<typeof api.updateChatSession>[2];
export function SessionDirectoryPicker({
  session,
  disabled,
  onRefresh,
}: {
  session: DocumentChatSession;
  disabled: boolean;
  onRefresh: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const directory = session.workDirectory;
  const workspaceName =
    directory?.split(/[/\\]/).filter(Boolean).at(-1) ?? directory;
  const chooseDirectory =
    window.neoreadDesktop?.chooseChatWorkDirectory ??
    (async () => (await api.chooseChatWorkDirectory()).directory);

  const perform = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const save = async (patch: DirectoryPatch) => {
    await api.updateChatSession(session.documentId, session.id, patch);
    setOpen(false);
    await onRefresh();
  };
  const pickDirectory = async () => {
    const selected = await chooseDirectory();
    if (selected) await save({ workDirectory: selected });
  };
  const openPicker = (control: HTMLButtonElement) => {
    if (open) {
      setOpen(false);
      return;
    }
    setAnchor(control);
    setQuery("");
    void perform(async () => {
      const entries = await api.chatWorkspaces();
      if (!entries.length && !directory) return pickDirectory();
      setWorkspaces(entries);
      setOpen(true);
    });
  };
  const activate = (workspace: Workspace) =>
    void perform(() => save({ workspaceId: workspace.id }));
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const visible = workspaces.filter((workspace) =>
    terms.every((term) =>
      `${workspace.name} ${workspace.directory}`
        .toLocaleLowerCase()
        .includes(term),
    ),
  );

  return (
    <>
      <Button
        variant="ghost"
        size={directory ? "xs" : "icon-xs"}
        className="max-w-[32%] bg-background dark:hover:bg-muted"
        title={directory || "选择工作目录"}
        aria-label={
          directory ? "切换工作目录，当前为" + workspaceName : "选择工作目录"
        }
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled || busy}
        onClick={(event) => openPicker(event.currentTarget)}
      >
        <Folder />
        {directory && <span className="truncate">{workspaceName}</span>}
      </Button>
      <Popover open={open} onOpenChange={(next) => !busy && setOpen(next)}>
        <PopoverContent
          anchor={anchor}
          align="start"
          sideOffset={7}
          className="w-64 max-w-[calc(100vw-1.5rem)] gap-1.5 p-1.5"
          initialFocus={workspaces.length > 1 ? search : undefined}
          finalFocus={() => anchor}
        >
          <PopoverTitle className="px-2 pt-1 text-xs text-muted-foreground">
            选择工作目录
          </PopoverTitle>
          {workspaces.length > 1 && (
            <Input
              ref={search}
              aria-label="搜索工作目录"
              placeholder="搜索工作目录"
              className="h-8"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (
                  event.key === "Enter" &&
                  !event.nativeEvent.isComposing &&
                  event.nativeEvent.keyCode !== 229 &&
                  visible[0] &&
                  !disabled &&
                  !busy
                ) {
                  event.preventDefault();
                  activate(visible[0]);
                }
              }}
            />
          )}
          {visible.length > 0 ? (
            <div className="grid max-h-52 gap-0.5 overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              {visible.map((workspace) => {
                const selected = workspace.directory === directory;
                const sameName = workspaces.some(
                  (other) =>
                    other.id !== workspace.id && other.name === workspace.name,
                );
                return (
                  <Button
                    key={workspace.id}
                    variant={selected ? "secondary" : "ghost"}
                    className="h-auto min-w-0 justify-start px-2 py-1.5 text-left"
                    disabled={disabled || busy}
                    title={workspace.directory}
                    aria-pressed={selected}
                    onClick={() => activate(workspace)}
                  >
                    <Folder className="size-3.5 text-muted-foreground" />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate">{workspace.name}</span>
                      {sameName && (
                        <span className="truncate text-xs text-muted-foreground">
                          {workspace.directory}
                        </span>
                      )}
                    </span>
                    {selected && <Check className="size-3.5" />}
                  </Button>
                );
              })}
            </div>
          ) : query.trim() ? (
            <p
              className="px-2 py-2 text-xs text-muted-foreground"
              role="status"
            >
              没有匹配的工作目录
            </p>
          ) : null}
          {directory && (
            <Button
              variant="ghost"
              className="justify-start px-2 font-normal text-muted-foreground"
              disabled={disabled || busy}
              onClick={() => void perform(() => save({ workDirectory: "" }))}
            >
              <FolderMinus className="size-3.5" />
              解除绑定
            </Button>
          )}
          <Button
            variant="ghost"
            className="justify-start border-t border-border/70 px-2 font-normal text-muted-foreground"
            disabled={disabled || busy}
            onClick={() => void perform(pickDirectory)}
          >
            <FolderPlus className="size-3.5" />
            选择其他文件夹
          </Button>
        </PopoverContent>
      </Popover>
    </>
  );
}
