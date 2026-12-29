import { chooseDirectory } from "./choose-directory";
import { useState } from "react";
import { api, type LocalModels, type LocalModelID } from "@neoread/api";
import { useSettingsSnapshot } from "./useSettingsSnapshot";
import { Button } from "@neoread/ui/components/button";
import { Progress } from "@neoread/ui/components/progress";

const titles = {
  layout: "版面分析 · PP-DocLayoutV4",
  vision: "视觉识别 · PaddleOCR-VL-1.8",
};
const origins = {
  custom: "自定义",
  env: "环境变量",
  downloaded: "已下载",
  bundled: "随包内置",
  missing: "无可用模型",
};
const states = {
  ready: "就绪",
  missing: "未安装",
  failed: "失败",
  downloading: "下载中",
};
const sources = {
  modelscope: "ModelScope",
  huggingface: "Hugging Face",
  "hf-mirror": "HF Mirror",
};
const ids = ["layout", "vision"] as const;
function size(bytes: number) {
  return (bytes / 1000000).toFixed(1) + " MB";
}

function interval(models: LocalModels) {
  return ids.some((id) => models[id].state === "downloading") ? 500 : undefined;
}

export function LocalModelSettings({
  open,
  active,
}: {
  open: boolean;
  active: boolean;
}) {
  return (
    <section
      id="settings-local-models"
      data-settings-block
      className="min-w-0 space-y-3"
    >
      {open && <ModelSession active={active} />}
    </section>
  );
}

function ModelSession({ active }: { active: boolean }) {
  const {
    snapshot: models,
    error,
    busy,
    run,
    retry,
  } = useSettingsSnapshot(active, api.localModels, interval);
  const [editing, setEditing] = useState<LocalModelID>();
  const [path, setPath] = useState("");
  return (
    <>
      <div
        className="flex flex-wrap items-center justify-between gap-3"
        aria-busy={busy || (!models && !error)}
        data-settings-loading={(!models && !error) || undefined}
      >
        <h3 className="text-sm font-medium">本地模型</h3>
        {models && (
          <label className="flex items-center gap-2 text-xs">
            下载源
            <select
              disabled={busy}
              className="rounded-md border bg-background px-2 py-1"
              value={models.source}
              onChange={(e) => {
                const source = models.sources.find((s) => s === e.target.value);
                if (source) void run(() => api.updateLocalModels({ source }));
              }}
            >
              {models.sources.map((s) => (
                <option key={s} value={s}>
                  {sources[s]}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {error && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 text-xs text-destructive"
        >
          {error}
          <Button size="sm" variant="outline" onClick={retry}>
            重试
          </Button>
        </div>
      )}
      {models &&
        ids.map((id) => {
          const model = models[id],
            downloading = model.state === "downloading";
          const save = (input?: string) =>
            run(
              async (session) => {
                const customPath =
                  input ?? ((await chooseDirectory()) || undefined);
                if (session.aborted || customPath === undefined) return;
                return api.updateLocalModels({ id, customPath });
              },
              () => {
                if (editing === id) setEditing(undefined);
              },
            );
          return (
            <div
              key={id}
              className="min-w-0 space-y-2 rounded-lg border p-3 text-xs"
            >
              <div className="flex flex-wrap justify-between gap-2">
                <strong className="font-medium">{titles[id]}</strong>
                <span className="text-muted-foreground">
                  {states[model.state]} · {origins[model.origin]}
                </span>
              </div>
              {(model.path || model.customPath) && (
                <p className="break-all text-muted-foreground">
                  {model.path || model.customPath}
                </p>
              )}
              {model.error && (
                <p role="alert" className="text-destructive">
                  {model.error}
                </p>
              )}
              {downloading && (
                <Progress
                  aria-label={titles[id] + "下载进度"}
                  value={(model.downloadedBytes / model.totalBytes) * 100}
                />
              )}
              <div className="flex flex-wrap items-center gap-2">
                <span className="mr-auto text-muted-foreground">
                  {downloading && size(model.downloadedBytes) + " / "}
                  {size(model.totalBytes)}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={
                    busy ||
                    (model.origin === "downloaded" && model.state === "ready")
                  }
                  onClick={() =>
                    void run(() => api.downloadLocalModel(id, downloading))
                  }
                >
                  {downloading ? "取消下载" : "下载"}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || downloading}
                  onClick={() => void save()}
                >
                  选择本地路径
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy || downloading}
                  onClick={() => {
                    setEditing(editing === id ? undefined : id);
                    setPath(model.customPath);
                  }}
                >
                  输入路径
                </Button>
                {model.customPath && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy || downloading}
                    onClick={() => void save("")}
                  >
                    恢复默认
                  </Button>
                )}
              </div>
              {editing === id && (
                <div className="flex gap-2">
                  <input
                    aria-label="本地路径"
                    className="min-w-0 flex-1 rounded-md border bg-background px-2"
                    placeholder={
                      id === "layout" ? "ONNX 文件或目录" : "GGUF 模型目录"
                    }
                    disabled={busy || downloading}
                    value={path}
                    onChange={(e) => setPath(e.target.value)}
                  />
                  <Button
                    size="sm"
                    disabled={busy || downloading || !path.trim()}
                    onClick={() => void save(path)}
                  >
                    保存
                  </Button>
                </div>
              )}
            </div>
          );
        })}
    </>
  );
}
