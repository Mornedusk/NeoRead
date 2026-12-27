import { open } from "node:fs/promises";
import catalog from "../../server/internal/neoread/local_models.json" with { type: "json" };

export function modelURL(
  model: { repository: string; revision: string },
  file: string,
) {
  const source = process.env.NEOREAD_MODEL_SOURCE || catalog.sources[0].id;
  const mirror = catalog.sources.find((m) => m.id === source);
  if (!mirror) throw new Error("未知模型源：" + source);
  return mirror.url
    .replace("{repo}", model.repository)
    .replace("{revision}", model.revision)
    .replace("{file}", file);
}
export async function download(url: string, part: string, limit: number) {
  const response = await fetch(url, { signal: AbortSignal.timeout(1800000) });
  if (!response.ok || !response.body)
    throw new Error(`模型下载失败：HTTP ${response.status}`);
  const file = await open(part, "wx", 0o600);
  const reader = response.body.getReader();
  let bytes = 0;
  try {
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      bytes += chunk.length;
      if (bytes > limit) throw new Error("模型文件过大");
      let offset = 0;
      while (offset < chunk.length) {
        const { bytesWritten } = await file.write(
          chunk,
          offset,
          chunk.length - offset,
        );
        if (!bytesWritten) throw new Error("模型保存失败");
        offset += bytesWritten;
      }
    }
    await file.sync();
  } finally {
    await reader.cancel().catch(() => {});
    await file.close();
  }
}
