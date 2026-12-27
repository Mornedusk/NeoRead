import { app, dialog, ipcMain, type BrowserWindow } from "electron";
import { resolve } from "node:path";
import { LINK_SCHEMES } from "../../../packages/neoread-core/src/neoread-link";
import { documentArguments } from "./open-files";
import type { DesktopRuntime } from "./index";
import type { LibraryMove, ServerManager } from "./server-manager";
import type { WindowManager } from "./window-manager";

export interface Launch {
  argv: string[];
  cwd: string;
}
export type AppLifecycle = ReturnType<typeof installLifecycle>;

// The lock and queue must exist before Electron is ready and the main bundle loads.
export function claimInstance() {
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  const queued: Launch[] = [];
  const enqueue = (_event: Electron.Event, argv: string[], cwd: string) =>
    queued.push({ argv, cwd });
  app.on("second-instance", enqueue);
  return {
    queued,
    detach: () => app.removeListener("second-instance", enqueue),
  };
}

export function installLifecycle(
  runtime: DesktopRuntime,
  windows: WindowManager,
  server: ServerManager,
  stop: () => void,
) {
  const { diagnostics, signal } = runtime;
  let phase: "running" | "flushing" | "flushed" | "stopping" | "stopped" =
    "running";
  let restartRequested = false;
  let pendingLibraryMove:
    (LibraryMove & { resolve: (ok: boolean) => void }) | undefined;
  const pendingFiles: string[] = [];
  let importFiles: ((paths: string[]) => Promise<void>) | undefined;

  function launch({ argv, cwd }: Launch) {
    if (phase !== "running") return;
    const link = argv.find((arg) =>
      LINK_SCHEMES.some((scheme) =>
        arg.toLowerCase().startsWith(scheme + "://"),
      ),
    );
    if (link) windows.openLink(link);
    const paths = documentArguments(argv, cwd, !!process.defaultApp);
    if (importFiles) void importFiles(paths);
    else pendingFiles.push(...paths);
  }
  app.on("second-instance", (_event, argv, cwd) => {
    if (phase !== "running") return;
    launch({ argv, cwd });
    // Windows permits foreground activation during this event.
    windows.focus();
  });
  function startLaunches(queued: Launch[]) {
    launch({ argv: process.argv, cwd: process.cwd() });
    queued.forEach(launch);
  }
  function ready(
    openFiles: NonNullable<typeof importFiles>,
    registerProtocol: boolean,
  ) {
    if (phase !== "running") return;
    importFiles = openFiles;
    const opening = openFiles(pendingFiles.splice(0));
    // Keep synchronous Windows registry access off the first-frame path.
    if (registerProtocol) {
      for (const scheme of LINK_SCHEMES) {
        if (process.defaultApp && process.argv.length >= 2)
          app.setAsDefaultProtocolClient(scheme, process.execPath, [
            resolve(process.argv[1]),
          ]);
        else app.setAsDefaultProtocolClient(scheme);
      }
    }
    return opening;
  }
  function restart() {
    if (phase !== "running" || restartRequested) return;
    restartRequested = true;
    app.quit();
  }
  function requestMove(move: LibraryMove) {
    if (phase !== "running" || restartRequested) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      pendingLibraryMove = { ...move, resolve };
      restart();
    });
  }
  async function fail(title: string, detail: string) {
    if (signal.aborted || phase === "flushed") return;
    phase = "flushed";
    pendingLibraryMove?.resolve(false);
    pendingLibraryMove = undefined;
    try {
      await diagnostics.failure(title, detail);
    } catch (error) {
      diagnostics.record("desktop.failure_dialog_failed", error);
    } finally {
      app.quit();
    }
  }
  function bindClose(
    window: BrowserWindow,
    savePlacement: () => Promise<void> | undefined,
  ) {
    window.on("close", (event) => {
      if (phase !== "running" && phase !== "flushing") return;
      event.preventDefault();
      if (phase === "flushing") return;
      phase = "flushing";
      const savingPlacement = savePlacement();
      // Close the visible UI immediately, but keep its renderer and local
      // server alive until the final save acknowledges completion.
      if (!pendingLibraryMove) window.hide();
      const timer = setTimeout(() => {
        void finish("保存超时，请重试。");
      }, 10000);
      const handler = (
        event: Electron.IpcMainEvent,
        error: string | null,
        noteSaveDiscarded?: boolean,
      ) => {
        if (
          event.sender !== window.webContents ||
          event.senderFrame !== window.webContents.mainFrame
        )
          return;
        void finish(error, noteSaveDiscarded === true);
      };
      const finish = async (
        error: string | null,
        noteSaveDiscarded = false,
      ) => {
        clearTimeout(timer);
        ipcMain.removeListener("neoread:flushed", handler);
        if (phase !== "flushing") return;
        if (error) {
          // A failed flush must never produce a migrated, stale snapshot.
          pendingLibraryMove?.resolve(false);
          pendingLibraryMove = undefined;
          diagnostics.record("reading.flush_failed", new Error(error));
          window.show();
          const result = await dialog.showMessageBox(window, {
            type: "warning",
            message: "阅读数据尚未保存",
            detail: error,
            buttons: ["返回阅读", "仍然退出"],
            defaultId: 0,
            cancelId: 0,
          });
          if (result.response === 0) {
            phase = "running";
            restartRequested = false;
            windows.focus();
            return;
          }
        }
        if (noteSaveDiscarded) {
          window.show();
          await dialog.showMessageBox(window, {
            type: "warning",
            message: "论文笔记保存失败",
            detail: "本次未保存的修改已丢弃。",
            buttons: ["知道了"],
          });
        }
        if (savingPlacement) await savingPlacement;
        if (phase !== "flushing") return;
        if (pendingLibraryMove) {
          const move = pendingLibraryMove;
          pendingLibraryMove = undefined;
          stop();
          try {
            await server.changeLibrary(move);
            move.resolve(true);
          } catch (error) {
            await dialog.showMessageBox(window, {
              type: "error",
              message: move.existing ? "打开文献库失败" : "文献库迁移失败",
              detail: `${(error as Error).message}\n原文献库已保留，将重新打开原来的位置。`,
              buttons: ["重新打开 NeoRead"],
            });
            move.resolve(false);
          }
        }
        phase = "flushed";
        app.quit();
      };
      ipcMain.on("neoread:flushed", handler);
      window.webContents.send("neoread:flush");
    });
  }
  app.on("before-quit", (event) => {
    if (phase === "stopping") {
      event.preventDefault();
      return;
    }
    if (phase === "stopped") return;
    const window = windows.main;
    if (window && !window.isDestroyed() && phase !== "flushed") {
      event.preventDefault();
      window.close();
      return;
    }
    phase = "stopping";
    stop();
    windows.disposeStartup();
    const shutdown = server.shutdown();
    if (shutdown) {
      event.preventDefault();
      void shutdown.finally(() => {
        finishShutdown();
        app.quit();
      });
      return;
    }
    finishShutdown();
  });
  function finishShutdown() {
    phase = "stopped";
    if (restartRequested) app.relaunch();
    diagnostics.record("desktop.stopping");
  }
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.on(signal, () => app.quit());
  app.on("window-all-closed", () => {
    if (!signal.aborted) app.quit();
  });
  return {
    get closing() {
      return phase !== "running" || restartRequested;
    },
    bindClose,
    restart,
    requestMove,
    fail,
    startLaunches,
    ready,
  };
}
