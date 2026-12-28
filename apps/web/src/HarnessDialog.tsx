import { useEffect, useState } from "react";
import { api } from "@neoread/api";
import type {
  HarnessKind,
  Provider,
  ProviderCandidate,
  AIConfig,
} from "@neoread/core";
import { Button } from "@neoread/ui/components/button";
import { Input } from "@neoread/ui/components/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@neoread/ui/components/dialog";
import { Picker, providerOptions } from "./ModelSelector";
import { changeCatalog, useReaderStore, translationAssistant } from "./store";

const kinds: Record<HarnessKind, string> = {
  agy: "Antigravity",
  claude: "Claude Code",
  codex: "Codex",
  dsh: "DeepSeek Harness",
};
export type HarnessAction =
  { type: "add" } | { type: "edit" | "delete"; entry: Provider };

export function tasksUsing(c: AIConfig, entry?: Provider) {
  const chat = !!entry && c.primary === entry.id;
  const translation = !!entry && translationAssistant(c) === entry.id;
  const independent = translation && !!c.translationProvider;
  const following = translation && !independent;
  const labels = [];
  if (chat) labels.push("问答");
  if (independent) labels.push("翻译");
  if (following) labels.push("翻译跟随问答");
  return { chat, independent, following, labels };
}

export function HarnessDialog({
  action,
  close,
}: {
  action: HarnessAction;
  close: () => void;
}) {
  const entry = action.type === "add" ? undefined : action.entry;
  const deleting = action.type === "delete";
  const providers = useReaderStore((s) => s.providers);
  const config = useReaderStore((s) => s.aiConfig)!;
  const saving = useReaderStore((s) => s.aiModelSaving);
  const revision = useReaderStore((s) => s.catalogRevision);
  const [openedAt] = useState(revision);
  const [kind, setKind] = useState<HarnessKind>(entry?.kind ?? "claude");
  const [path, setPath] = useState(entry?.binary ?? "");
  const [name, setName] = useState(entry?.name ?? "");
  const [candidates, setCandidates] = useState<ProviderCandidate[]>([]);
  const [replaceChat, setChat] = useState("");
  const [replaceTranslation, setTranslation] = useState("");
  const [error, setError] = useState("");
  const choose = window.neoreadDesktop?.chooseHarnessFile;
  const tasks = tasksUsing(config, entry);
  const [confirmed, setConfirmed] = useState(false);
  const replacements = providerOptions(providers).filter(
    (p) => !p.disabled && p.id !== entry?.id,
  );
  const stale = openedAt !== revision;
  useEffect(() => {
    if (deleting) return;
    const controller = new AbortController();
    setCandidates([]);
    void api
      .providerCandidates(kind, controller.signal)
      .then((items) => {
        if (controller.signal.aborted) return;
        setCandidates(items);
        if (!entry && items.length === 1 && !items[0].matchedEntryId)
          setPath((current) => current || items[0].path);
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(err.message);
      });
    return () => controller.abort();
  }, [kind, entry, deleting]);
  const title = deleting ? "移除助手" : entry ? "编辑助手" : "添加助手";
  const needsConfirmation =
    entry && !entry.available && path && path === entry.binary;
  const rebind = entry && (path !== entry.binary || confirmed);
  async function submit() {
    setError("");
    try {
      await changeCatalog((rev) => {
        if (rev !== openedAt) throw new Error("清单已更新，请重新打开此对话框");
        if (action.type === "delete")
          return api.deleteProvider(rev, action.entry.id, {
            replaceChat,
            replaceTranslation,
          });
        if (entry)
          return api.editProvider(rev, entry.id, {
            name,
            ...(rebind ? { path } : {}),
          });
        return api.addProvider(rev, { kind, name, path });
      });
      close();
    } catch (err) {
      setError((err as Error).message);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) close();
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {deleting
              ? "仅从 NeoRead 移出，不会卸载本机程序或删除聊天记录。"
              : "确认后，NeoRead 将在本机运行所选程序。请只选择信任的文件。"}
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid min-w-0 gap-4 text-sm"
          onSubmit={(event) => {
            event.preventDefault();
            if (!saving && !stale) void submit();
          }}
        >
          {deleting ? (
            <div className="grid min-w-0 gap-3">
              <strong className="truncate">{entry?.name}</strong>
              {tasks.labels.length > 0 && (
                <p>受影响任务：{tasks.labels.join("、")}</p>
              )}
              {tasks.chat && (
                <div className="grid gap-1.5">
                  问答助手
                  <Picker
                    label="替代问答助手"
                    value={replaceChat}
                    options={[
                      { id: "", name: "暂不使用问答" },
                      ...replacements,
                    ]}
                    onChange={setChat}
                  />
                </div>
              )}
              {tasks.independent && (
                <div className="grid gap-1.5">
                  翻译助手
                  <Picker
                    label="替代翻译助手"
                    value={replaceTranslation}
                    options={[{ id: "", name: "暂停翻译" }, ...replacements]}
                    onChange={setTranslation}
                  />
                </div>
              )}
              {tasks.following && (
                <p className="text-muted-foreground">
                  {replaceChat
                    ? "翻译将跟随新的问答助手。"
                    : "翻译也将暂停，直到你选择问答助手。"}
                </p>
              )}
              {entry?.source === "scan" && (
                <p className="text-muted-foreground">
                  下次打开设置或扫描本机时，仍能检测到的安装会重新加入。
                </p>
              )}
            </div>
          ) : (
            <>
              <div className="grid gap-1.5">
                协议
                <Picker
                  label="助手协议"
                  disabled={!!entry}
                  value={kind}
                  options={Object.entries(kinds).map(([id, name]) => ({
                    id,
                    name,
                    harness: id,
                  }))}
                  onChange={(id) => {
                    setKind(id as HarnessKind);
                    setPath("");
                    setError("");
                  }}
                />
              </div>
              <label className="grid gap-1.5">
                显示名称
                <Input
                  placeholder={kinds[kind]}
                  value={name}
                  onChange={(e) => setName(e.currentTarget.value)}
                />
              </label>
              <div className="grid min-w-0 gap-1.5">
                <label htmlFor="harness-file">可执行文件</label>
                <div className="flex min-w-0 gap-2">
                  <Input
                    id="harness-file"
                    required={!entry || !!entry.binary}
                    value={path}
                    className="min-w-0 flex-1 font-mono"
                    placeholder="输入程序的绝对路径"
                    onChange={(e) => {
                      setPath(e.currentTarget.value);
                      setConfirmed(false);
                    }}
                  />
                  {choose && (
                    <Button
                      type="button"
                      variant="outline"
                      onClick={async () => {
                        try {
                          const value = await choose();
                          if (value) {
                            setPath(value);
                            setConfirmed(true);
                          }
                        } catch (err) {
                          setError((err as Error).message);
                        }
                      }}
                    >
                      浏览…
                    </Button>
                  )}
                </div>
                {needsConfirmation && !confirmed && (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => setConfirmed(true)}
                  >
                    重新确认此路径
                  </Button>
                )}
                {candidates.length > 0 && (
                  <Picker
                    label="使用检测到的路径"
                    value=""
                    options={[
                      { id: "", name: "使用检测到的路径", disabled: true },
                      ...candidates.map((c) => ({
                        id: c.path,
                        name: c.path,
                        disabled:
                          !!c.matchedEntryId && c.matchedEntryId !== entry?.id,
                      })),
                    ]}
                    onChange={(path) => {
                      setPath(path);
                      setConfirmed(true);
                    }}
                  />
                )}
              </div>
              {rebind && tasks.labels.length > 0 && (
                <p className="text-muted-foreground">
                  更换程序将重置{tasks.labels.join("、")}
                  的模型与强度。原有重译任务需重新发起。
                </p>
              )}
            </>
          )}
          {(error || stale) && (
            <p role="alert" className="text-destructive">
              {stale ? "清单已更新，请核对后重新打开此对话框。" : error}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={close}
              disabled={saving}
            >
              取消
            </Button>
            <Button
              type="submit"
              variant={deleting ? "destructive" : "default"}
              disabled={
                saving ||
                stale ||
                (!deleting && entry && !rebind && name === entry.name) ||
                (!deleting && (!entry || !!entry.binary) && !path.trim())
              }
            >
              {deleting ? "确认移除" : entry ? "保存" : "添加助手"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
