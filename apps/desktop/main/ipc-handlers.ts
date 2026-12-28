import { renderMarkdownPDF, cancelMarkdownPDF } from "./markdown-pdf";
import { saveExportFile } from "./export-file";
import { writeClipboardImage, writeClipboardText } from "./clipboard";
import { commandLineStatus, setCommandLine } from "./command-line";
import { app, dialog, ipcMain, shell, type BrowserWindow } from "electron";
import { join, dirname } from "node:path";
import { realpath, lstat } from "node:fs/promises";
import {
  hasLibraryDatabase,
  resetLibraryDirectory,
  validateLibraryDirectory,
} from "./library-location";
import type { DesktopRuntime } from "./index";
import type { AppLifecycle } from "./app-lifecycle";
import type { ServerManager, Connection } from "./server-manager";
import type { WindowManager } from "./window-manager";
import type { ProxySettingsService } from "./proxy-settings";
import { assertSafeLibraryPath } from "./library-path-safety";
interface HandlerContext {
  window: BrowserWindow;
  windows: WindowManager;
  connection: Connection;
  server: ServerManager;
  lifecycle: AppLifecycle;
  diagnostics: DesktopRuntime["diagnostics"];
  proxyReady: Promise<ProxySettingsService>;
  importPaths: (paths: string[], folder: string) => Promise<string[]>;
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
  const installationDirectory = app.isPackaged
    ? dirname(process.execPath)
    : undefined;
  const commandLineHost = {
    packaged: app.isPackaged,
    binary: join(server.bin, "neoread.exe"),
    env: process.env,
  };

  function handle(channel: string, invoke: (...args: unknown[]) => unknown) {
    ipcMain.handle(channel, (event, ...args) => {
      if (
        event.sender !== window.webContents ||
        event.senderFrame !== window.webContents.mainFrame ||
        new URL(event.senderFrame.url).origin !== url
      )
        throw new Error("Invalid sender");
      return invoke(...args);
    });
  }

  // Diagnostics and clipboard own their sender checks.
  ipcMain.on("neoread:diagnostic-event", (event, value) =>
    diagnostics.receive(event, value),
  );
  ipcMain.on("neoread:diagnostic-settings", (event, value) =>
    diagnostics.receiveSettings(event, value),
  );
  ipcMain.handle("neoread:export-diagnostics", (event) =>
    diagnostics.invoke(event),
  );
  ipcMain.handle("neoread:clipboard-write", (event, text: unknown) =>
    writeClipboardText(event, text, window.webContents, url),
  );
  ipcMain.handle(
    "neoread:clipboard-write-image",
    (event, data: unknown, text: unknown) =>
      writeClipboardImage(event, data, text, window.webContents, url),
  );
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
  let choosingLibrary = false;
  function libraryAction(channel: string, action: () => Promise<boolean>) {
    handle(channel, async () => {
      if (choosingLibrary || lifecycle.closing) return false;
      choosingLibrary = true;
      try {
        return await action();
      } finally {
        choosingLibrary = false;
      }
    });
  }
  libraryAction("neoread:import-library", async () => {
    const selected = await dialog.showOpenDialog(window, {
      title: "选择已有的 NeoRead 文献库文件夹",
      properties: ["openDirectory"],
    });
    if (selected.canceled || !selected.filePaths[0]) return false;
    const destination = await realpath(selected.filePaths[0]);
    await assertSafeLibraryPath(destination, installationDirectory);
    const current = activeLibrary
      ? await realpath(activeLibrary).catch(() => undefined)
      : undefined;
    if (destination === current) return false;
    await validateLibraryDirectory(destination, server.binary);
    const confirmed = await dialog.showMessageBox(window, {
      type: "question",
      message: "导入已有文献库并重启 NeoRead？",
      detail: `文献库位置：${destination}\n将直接切换到这个文献库，原来的文献库会保留，不会合并数据。`,
      buttons: ["打开并重启", "取消"],
      defaultId: 0,
      cancelId: 1,
    });
    return (
      confirmed.response === 0 &&
      lifecycle.requestMove({ destination, existing: true })
    );
  });
  libraryAction("neoread:reset-library", async () => {
    if (!libraryWarning) return false;
    const userData = app.getPath("userData");
    const destination = join(userData, "library");
    await assertSafeLibraryPath(destination, installationDirectory);
    const existing = await hasLibraryDatabase(destination);
    const confirmed = await dialog.showMessageBox(window, {
      type: "question",
      message: existing
        ? "改用默认位置的文献库并重启？"
        : "新建空文献库并重启？",
      detail: `${existing ? "将打开默认位置已有的文献库" : "将在默认位置新建空文献库"}：${destination}\n原文献库位置不再自动连接。原文献库恢复后（例如重新连接存储设备），可通过“导入文献库”重新打开。`,
      buttons: [existing ? "打开并重启" : "新建并重启", "取消"],
      defaultId: 1,
      cancelId: 1,
    });
    if (confirmed.response !== 0 || lifecycle.closing) return false;
    await resetLibraryDirectory(userData);
    diagnostics.logs.record("desktop", {
      level: "info",
      event: "library.reset_to_default",
      detail: existing ? "existing" : "new",
    });
    lifecycle.restart();
    return true;
  });
  libraryAction("neoread:move-library", async () => {
    if (libraryWarning) return false;
    const selected = await dialog.showOpenDialog(window, {
      title: "选择文献库保存位置（将在其中新建 NeoRead Library）",
      properties: ["openDirectory", "createDirectory"],
    });
    if (selected.canceled || !selected.filePaths[0]) return false;
    const destination = join(
      await realpath(selected.filePaths[0]),
      "NeoRead Library",
    );
    await assertSafeLibraryPath(destination, installationDirectory);
    // The server's SQLite DSN treats ? as the start of query parameters.
    if (destination.includes("?"))
      throw new Error("文献库路径不能包含 ?，请选择其他位置。");
    try {
      await lstat(destination);
      throw new Error("所选位置已有 NeoRead Library 文件夹，请选择其他位置。");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const confirmed = await dialog.showMessageBox(window, {
      type: "question",
      message: "迁移文献库并重启 NeoRead？",
      detail: `新位置：${destination}\nPDF、笔记、批注和阅读记录将一起复制。原文献库保留。`,
      buttons: ["迁移并重启", "取消"],
      defaultId: 0,
      cancelId: 1,
    });
    return (
      confirmed.response === 0 &&
      lifecycle.requestMove({ destination, existing: false })
    );
  });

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
