import type { FlushResult } from "../bridge";
import { appIPC } from "./ipc-source";
import { app, dialog, ipcMain } from "electron";
import { resolve } from "node:path";
import { LINK_SCHEMES } from "@neoread/core/neoread-link";
import { documentArguments } from "./open-files";
import type { DesktopRuntime } from "./index";
import type { LibraryMove, ServerManager } from "./server-manager";
import type { WindowManager } from "./window-manager";

export interface Launch {
  argv: string[];
  cwd: string;
}
export type AppLifecycle = ReturnType<typeof installLifecycle>;

const flushTimeoutMs = 60_000;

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
    if (forceClose) return forceClose("runtime_failure");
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
  const window = windows.main;
  let unresponsive = false;
  let forceClose: ((reason: string) => void) | undefined;
  window.on("unresponsive", () => {
    unresponsive = true;
    forceClose?.("unresponsive");
  });
  window.on("responsive", () => {
    unresponsive = false;
  });
  let flush: (() => void) | undefined;
  let flushSequence = 0;
  window.on("close", (event) => {
    if (phase === "stopped" || phase === "stopping") return;
    event.preventDefault();
    if (phase !== "running") return;
    if (flush) flush();
    else queueMicrotask(() => app.quit());
  });
  function bindClose(origin: string, savePlacement: () => Promise<void>) {
    flush = () => {
      phase = "flushing";
      const requestId = ++flushSequence;
      const savingPlacement = savePlacement();
      // Close the visible UI immediately, but keep its renderer and local
      // server alive until the final save acknowledges completion.
      if (!pendingLibraryMove) window.hide();
      const ipc = appIPC(window, origin);
      // One outstanding probe at a time. The main process owns the clock
      // so background timer throttling cannot expire a healthy renderer.
      let timer: ReturnType<typeof setTimeout>;
      const probe = (channel: "neoread:flush" | "neoread:flush-ping") => {
        timer = setTimeout(() => forceClose?.("ack_timeout"), 2000);
        try {
          window.webContents.send(channel, requestId);
        } catch {
          forceClose?.("send_failed");
        }
      };
      const ack = ipc.listen((id: number) => {
        if (id !== requestId) return;
        clearTimeout(timer);
        timer = setTimeout(() => probe("neoread:flush-ping"), 1000);
      });
      const closed = () => forceClose?.("window_closed");
      const cleanup = () => {
        clearTimeout(timer);
        clearTimeout(saveDeadline);
        window.removeListener("closed", closed);
        ipcMain.removeListener("neoread:flush-ack", ack);
        forceClose = undefined;
        ipcMain.removeListener("neoread:flushed", handler);
      };
      forceClose = (reason) => {
        cleanup();
        diagnostics.logs.record("desktop", {
          level: "warn",
          event: "reading.flush_aborted",
          reason,
        });
        pendingLibraryMove?.resolve(false);
        pendingLibraryMove = undefined;
        restartRequested = false;
        phase = "flushed";
        // Leave the native close / before-quit stack before quitting again.
        queueMicrotask(() => app.quit());
      };
      const handler = ipc.listen((id: number, result: FlushResult) => {
        if (id === requestId) void finish(result);
      });
      const finish = async (saved: FlushResult, timedOut = false) => {
        cleanup();
        if (phase !== "flushing") return;
        if (saved?.ok !== true) {
          const error = saved?.error || "保存失败，请重试。";
          // A failed flush must never produce a migrated, stale snapshot.
          pendingLibraryMove?.resolve(false);
          pendingLibraryMove = undefined;
          restartRequested = false;
          if (timedOut) {
            diagnostics.logs.record("desktop", {
              level: "warn",
              event: "reading.flush_timeout",
              durationMs: flushTimeoutMs,
            });
          } else {
            diagnostics.record("reading.flush_failed", new Error(error));
          }
          window.show();
          const result = await dialog
            .showMessageBox(window, {
              type: "warning",
              message: "阅读数据尚未保存",
              detail: error,
              buttons: ["返回阅读", "仍然退出"],
              defaultId: 0,
              cancelId: 0,
            })
            .catch((error) => {
              diagnostics.record("desktop.failure_dialog_failed", error);
              return { response: 0 };
            });
          if (phase !== "flushing") return;
          if (result.response === 0) {
            phase = "running";
            windows.focus();
            return;
          }
        }
        if (saved?.ok && saved.noteSaveDiscarded) {
          window.show();
          await dialog.showMessageBox(window, {
            type: "warning",
            message: "论文笔记保存失败",
            detail: "本次未保存的修改已丢弃。",
            buttons: ["知道了"],
          });
        }

        if (phase !== "flushing") return;
        // Placement is a cache. Give it a bounded drain after all user decisions.
        await new Promise<void>((resolve) => {
          const deadline = setTimeout(resolve, 500);
          void savingPlacement.then(() => {
            clearTimeout(deadline);
            resolve();
          });
        });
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
      // Heartbeats prove only that preload can run. They never extend the
      // save deadline, and the deadline ends before any native decision.
      const saveDeadline = setTimeout(() => {
        try {
          window.webContents.send("neoread:flush-cancel", requestId);
        } catch {
          return forceClose?.("send_failed");
        }
        void finish(
          {
            ok: false,
            error:
              "保存阅读数据超时。可以返回阅读后重试，仍然退出可能丢失未保存的修改。",
          },
          true,
        );
      }, flushTimeoutMs);
      window.once("closed", closed);
      ipcMain.on("neoread:flush-ack", ack);
      ipcMain.on("neoread:flushed", handler);
      if (unresponsive) return forceClose("unresponsive");
      probe("neoread:flush");
    };
  }
  app.on("before-quit", (event) => {
    if (phase === "stopping") {
      event.preventDefault();
      return;
    }
    if (phase === "stopped") return;
    if (flush && !window.isDestroyed() && phase !== "flushed") {
      event.preventDefault();
      if (phase === "running") flush();
      return;
    }
    phase = "stopping";
    stop();
    // Desktop saves explicitly via IPC. Never wait for Chromium unload again.
    if (!window.isDestroyed()) window.destroy();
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
