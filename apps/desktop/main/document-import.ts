import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { importForm } from "@neoread/api/import-form";
import { documentFile } from "./open-files";
import type { Connection } from "./server-manager";

interface BatchActions {
  upload: (path: string) => Promise<string>;
  closed: () => boolean;
  refresh: () => void;
  open?: (id: string) => void;
}

export async function importBatch(paths: string[], actions: BatchActions) {
  const imported: string[] = [];
  let error: Error | undefined;
  for (const path of paths) {
    if (actions.closed()) break;
    if (!documentFile.test(path)) continue;
    try {
      imported.push(await actions.upload(path));
    } catch (cause) {
      error = cause instanceof Error ? cause : new Error("导入失败");
      break;
    }
  }
  if (imported.length && !actions.closed()) {
    actions.refresh();
    // The renderer opens the first ID of each notification.
    if (actions.open)
      for (const id of imported) {
        if (actions.closed()) break;
        actions.open(id);
      }
  }
  return { imported, error };
}

// Local paths and the authenticated server connection stay in main.
export async function uploadDocument(
  { url, token }: Connection,
  path: string,
  folder: string,
): Promise<string> {
  // Node filesystem errors include the absolute path. Don't forward it over IPC.
  const bytes = await readFile(path).catch((error: NodeJS.ErrnoException) => {
    throw Object.assign(
      new Error("无法读取所选 PDF，请检查文件位置和访问权限。"),
      { code: error.code },
    );
  });
  const file = new File([bytes], basename(path));
  const response = await fetch(`${url}/api/documents`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: importForm(file, folder),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "导入失败");
  if (typeof result.id !== "string" || !result.id)
    throw new Error("导入响应无效");
  return result.id;
}

export function importErrorCode(error: Error) {
  const code = (error as NodeJS.ErrnoException).code;
  return code && ["EPERM", "EACCES", "EBUSY", "ENOENT"].includes(code)
    ? code
    : "import";
}
