import { chooseDirectory } from "./choose-directory";
import { useEffect, useState } from "react";
import { api, type LocalModels, type LocalModelID } from "@neoread/api";
import { Button } from "@neoread/ui/components/button";
import { Progress } from "@neoread/ui/components/progress";

const titles = {
  layout: "版面分析 · PP-DocLayoutV4",
  vision: "文字、公式与表格 · PaddleOCR-VL-1.8",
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

export function LocalModelSettings({ open }: { open: boolean }) {
  const [models, setModels] = useState<LocalModels>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<LocalModelID>();
  const [path, setPath] = useState("");
  useEffect(() => {
    if (!open) {
      setModels(undefined);
      setError("");
      setEditing(undefined);
      return;
    }
    if (
      busy ||
      (models && !ids.some((id) => models[id].state === "downloading"))
    )
      return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const data = await api.localModels(controller.signal);
        if (controller.signal.aborted) return;
        setModels(data);
      } catch (e) {
        if (!controller.signal.aborted) setError((e as Error).message);
      }
    }
    if (models) timer = setTimeout(read, 500);
    else void read();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [open, busy, models]);
  async function run(action: () => Promise<LocalModels | undefined>) {
    setBusy(true);
    setError("");
    try {
      const data = await action();
      if (data) {
        setModels(data);
        setEditing(undefined);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section
      id="settings-local-models"
      tabIndex={-1}
      className="space-y-3 outline-none"
    >
      <div className="flex items-center justify-between gap-3">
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
        <div role="alert" className="text-xs text-destructive">
          {error}
        </div>
      )}
      {models &&
        ids.map((id) => {
          const model = models[id],
            downloading = model.state === "downloading";
          const save = (customPath: string) =>
            api.updateLocalModels({ id, customPath });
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
                  onClick={() =>
                    void run(async () => {
                      const directory = await chooseDirectory();
                      if (directory) return save(directory);
                    })
                  }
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
                    onClick={() => void run(() => save(""))}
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
                    value={path}
                    onChange={(e) => setPath(e.target.value)}
                  />
                  <Button
                    size="sm"
                    disabled={busy || !path.trim()}
                    onClick={() => void run(() => save(path))}
                  >
                    保存
                  </Button>
                </div>
              )}
            </div>
          );
        })}
    </section>
  );
}
