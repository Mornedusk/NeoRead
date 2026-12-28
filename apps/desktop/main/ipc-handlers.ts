import { nativeTarget } from "../native-target";
import { renderMarkdownPDF, cancelMarkdownPDF } from "./markdown-pdf";
import { saveExportFile } from "./export-file";
import { writeClipboardImage, writeClipboardText } from "./clipboard";
import { commandLineStatus, setCommandLine } from "./command-line";
import { app, dialog, ipcMain, shell, type BrowserWindow } from "electron";
import { join } from "node:path";
import { appIPC } from "./ipc-source";
import { createLibraryPicker } from "./library-picker";
import type { DesktopRuntime } from "./index";
import type { AppLifecycle } from "./app-lifecycle";
import type { ServerManager, Connection } from "./server-manager";
import type { WindowManager } from "./window-manager";
import type { ProxySettingsService } from "./proxy-settings";

interface HandlerContext {
  window: BrowserWindow;
  windows: WindowManager;
  connection: Connection;
  server: ServerManager;
  lifecycle: AppLifecycle;
  diagnostics: DesktopRuntime["diagnostics"];
  proxyReady: Promise<ProxySettingsService>;
  importPaths: (paths: string[], folder: string) => Promise<void>;
}

export function registerIpcHandlers({
  window,
  windows,
  connection,
  server,
  lifecycle,
  diagnostics,
  proxyReady,
  importPaths,
}: HandlerContext) {
  const { url, activeLibrary, libraryWarning } = connection;
  const commandLineHost = {
    packaged: app.isPackaged,
    binary: join(server.bin, nativeTarget().cli),
    env: process.env,
  };

  const source = appIPC(window, url);
  function handle(channel: string, invoke: (...args: unknown[]) => unknown) {
    ipcMain.handle(channel, source.invoke(invoke));
  }
  ipcMain.on("neoread:diagnostic-event", source.listen(diagnostics.receive));
  ipcMain.on(
    "neoread:diagnostic-settings",
    source.listen(diagnostics.setSettings),
  );
  handle("neoread:export-diagnostics", diagnostics.export);
  handle("neoread:clipboard-write", writeClipboardText);
  handle("neoread:clipboard-write-image", writeClipboardImage);
  // Exports
  handle("neoread:save-export-file", async (name: unknown, bytes: unknown) => {
    diagnostics.record("document.export.save_start");
    try {
      const saved = await saveExportFile(window, name, bytes);
      diagnostics.record(
        saved ? "document.export.saved" : "document.export.save_cancelled",
      );
      return saved;
    } catch (error) {
      diagnostics.record("document.export.save_failed", error);
      throw new Error("文件保存失败，请重试");
    }
  });
  handle("neoread:markdown-pdf", (id: unknown, html: unknown) => {
    return renderMarkdownPDF(id, html);
  });
  handle("neoread:cancel-markdown-pdf", (id: unknown) => {
    if (typeof id === "string") cancelMarkdownPDF(id);
  });
  // Library changes share a single picker and the quit/flush barrier.
  handle("neoread:library-location", () => activeLibrary ?? "");
  handle("neoread:library-warning", () => libraryWarning);
  const picker = createLibraryPicker(
    window,
    connection,
    server,
    lifecycle,
    diagnostics,
  );
  handle("neoread:import-library", picker.importLibrary);
  handle("neoread:reset-library", picker.resetLibrary);
  handle("neoread:move-library", picker.moveLibrary);

  // Settings
  handle("neoread:proxy-settings", async () => {
    return (await proxyReady).state();
  });
  handle("neoread:save-proxy-settings", async (value: unknown) => {
    return (await proxyReady).save(value);
  });
  handle("neoread:check-proxy", async (value: unknown) => {
    return (await proxyReady).check(value, server.binary);
  });
  handle("neoread:command-line", () => {
    return commandLineStatus(commandLineHost);
  });
  handle("neoread:set-command-line", (installed: unknown) => {
    if (typeof installed !== "boolean") throw new Error("Invalid request");
    return setCommandLine(commandLineHost, installed);
  });
  handle("neoread:restart", lifecycle.restart);
  handle("neoread:appearance", windows.setAppearance);
  handle("neoread:document-tab-active", windows.setDocumentTabActive);

  // Documents and navigation
  handle("neoread:take-links", windows.takeLinks);
  handle("neoread:take-opened-files", windows.takeOpenedFiles);
  handle("neoread:open-external", windows.openExternal);
  handle(
    "neoread:document-file",
    async (id: unknown, type: unknown, action: unknown) => {
      // Only library-owned copies, addressed by content hash, can be reached.
      if (
        !activeLibrary ||
        typeof id !== "string" ||
        !/^[0-9a-f]{32}$/.test(id) ||
        type !== "pdf" ||
        (action !== "show" && action !== "open")
      )
        throw new Error("Invalid document");
      const file = join(activeLibrary, "papers", `${id}.${type}`);
      if (action === "show") shell.showItemInFolder(file);
      else {
        const error = await shell.openPath(file);
        if (error) throw new Error(error);
      }
    },
  );
  handle("neoread:choose-harness-file", async () => {
    const selected = await dialog.showOpenDialog(window, {
      title: "选择助手程序",
      properties: ["openFile"],
      filters:
        process.platform === "win32"
          ? [{ name: "可执行文件", extensions: ["exe", "cmd", "bat"] }]
          : undefined,
    });
    return selected.canceled ? null : selected.filePaths[0] || null;
  });
  handle("neoread:choose-chat-work-directory", async () => {
    const selected = await dialog.showOpenDialog(window, {
      title: "选择工作目录",
      properties: ["openDirectory", "createDirectory"],
    });
    return selected.canceled ? null : selected.filePaths[0] || null;
  });
  handle("neoread:import", async (folder: unknown) => {
    if (typeof folder !== "string") throw new Error("Invalid folder");
    const selected = await dialog.showOpenDialog(window, {
      properties: ["openFile", "multiSelections"],
      filters: [{ name: "PDF", extensions: ["pdf"] }],
    });
    if (!selected.canceled) await importPaths(selected.filePaths, folder);
  });
}
