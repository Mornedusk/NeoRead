import { BrowserWindow, dialog, nativeTheme, session, shell } from "electron";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { startupAppearanceArgument } from "../startup-appearance";
import type { openStartupCache } from "./startup-appearance-cache";
import { prepareStartupExit } from "./startup-exit";
import { annotationUndoShortcut } from "../../../packages/neoread-core/src/undo-shortcut";
import { zoomCommand } from "../../../packages/neoread-core/src/zoom-shortcut";
import { documentTabCommand } from "../../../packages/neoread-core/src/document-tab-shortcut";
import {
  parseNeoReadLink,
  type NeoReadLinkTarget,
} from "../../../packages/neoread-core/src/neoread-link";
import { documentFile } from "./open-files";
import type { createStartupWindow } from "./startup-window";
import type { DesktopRuntime } from "./index";
import type { Connection } from "./server-manager";
import type { AppLifecycle } from "./app-lifecycle";
export type WindowManager = ReturnType<typeof createWindowManager>;

/** Window background before the renderer paints, matching the theme. */
function windowBackground(appearance: unknown, palettes: unknown) {
  const option = (key: string) =>
    typeof palettes === "object" && palettes !== null && key in palettes
      ? (palettes as Record<string, unknown>)[key]
      : undefined;
  const system = appearance !== "light" && appearance !== "sepia";
  const dark =
    appearance === "dark" || (system && nativeTheme.shouldUseDarkColors);
  if (!dark)
    return appearance === "sepia" ||
      (system && option("systemLightMode") === "sepia")
      ? "#eeede7"
      : "#ffffff";
  // Pure black keeps the neutral dark window; graphite is the default.
  const contrast = option(
    appearance === "dark" ? "pdfDarkContrast" : "systemDarkContrast",
  );
  return contrast === "high" ? "#171717" : "#211e21";
}
export function createWindowManager(
  { diagnostics, startupStage }: DesktopRuntime,
  startup: ReturnType<typeof createStartupWindow>,
  cache: ReturnType<typeof openStartupCache>,
) {
  let startupWindow: typeof startup | undefined = startup;
  let main: BrowserWindow | undefined;
  let documentTabActive = false;
  function focus() {
    const target = startupWindow?.nativeWindow ?? main;
    if (!target || target.isDestroyed()) return;
    if (target.isMinimized()) target.restore();
    target.show();
    target.focus();
  }
  function disposeStartup() {
    startupWindow?.dispose();
    startupWindow = undefined;
  }
  // Until preload claims a channel, preserve arrivals in order.
  function inbox<T>(channel: string) {
    let claimed = false;
    const queue: T[] = [];
    return {
      send(value: T) {
        if (claimed && main && !main.isDestroyed())
          main.webContents.send(channel, value);
        else queue.push(value);
      },
      take() {
        claimed = true;
        return queue.splice(0);
      },
    };
  }
  const links = inbox<NeoReadLinkTarget>("neoread:open-link");
  const files = inbox<{ documents: string[] }>("neoread:open-files");
  function openLink(link: string) {
    const target = parseNeoReadLink(link);
    if (target) links.send(target);
  }
  async function openExternal(url: unknown) {
    if (typeof url !== "string" || !/^https?:\/\//i.test(url))
      throw new Error("Invalid link");
    await shell.openExternal(new URL(url).toString());
  }
  function applyAppearance(appearance: unknown) {
    nativeTheme.themeSource =
      appearance === "light" || appearance === "dark"
        ? appearance
        : appearance === "sepia"
          ? "light"
          : "system";
    void cache
      .saveAppearance(appearance)
      .catch((error) =>
        diagnostics.record("startup.appearance_cache_failed", error),
      );
  }
  function setAppearance(appearance: unknown, palettes: unknown) {
    if (
      appearance !== "light" &&
      appearance !== "sepia" &&
      appearance !== "dark" &&
      appearance !== "system"
    )
      throw new Error("Invalid appearance");
    applyAppearance(appearance);
    main?.setBackgroundColor(windowBackground(appearance, palettes));
  }

  async function createMain(connection: Connection, lifecycle: AppLifecycle) {
    const { url, token: serverToken, activeLibrary } = connection;
    const preferences: unknown = !activeLibrary
      ? {}
      : await fetch(`${url}/api/settings?startup=1`, {
          headers: { Authorization: `Bearer ${serverToken}` },
          signal: AbortSignal.timeout(3000),
        }).then((r) => {
          if (!r.ok) throw new Error("无法读取窗口主题设置");
          return r.json();
        });

    if (lifecycle.closing) return;
    diagnostics.setSettings(preferences);
    const appearance =
      typeof preferences === "object" &&
      preferences !== null &&
      "appearance" in preferences
        ? preferences.appearance
        : undefined;
    applyAppearance(appearance);
    startupStage("startup.preferences_ready");
    const window = new BrowserWindow({
      show: false,
      width: 1440,
      height: 940,
      minWidth: 1000,
      minHeight: 660,
      title: "NeoRead",
      autoHideMenuBar: true,
      backgroundColor: windowBackground(appearance, preferences),
      webPreferences: {
        preload: join(__dirname, "preload.cjs"),
        additionalArguments: [startupAppearanceArgument(preferences)],
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    main = window;
    window.once("closed", () => {
      main = undefined;
    });
    // Capture once per close, while the window still has its normal bounds.
    lifecycle.bindClose(window, () => {
      if (startupWindow) return;
      return cache
        .savePlacement({
          bounds: window.getNormalBounds(),
          maximized: window.isMaximized(),
        })
        .catch((error) =>
          diagnostics.record("startup.placement_cache_failed", error),
        );
    });
    session.defaultSession.setPermissionRequestHandler(
      (contents, permission, callback, details) => {
        // Only NeoRead's own page may list installed fonts, for the
        // translation font picker; every other request stays denied.
        let origin = "";
        try {
          origin = new URL(details.requestingUrl).origin;
        } catch {
          /* not a URL */
        }
        callback(
          permission === "local-fonts" &&
            contents === window.webContents &&
            origin === url,
        );
      },
    );
    window.webContents.on("render-process-gone", (_event, details) => {
      diagnostics.logs.record("desktop", {
        level: "error",
        event: "renderer.exited",
        reason: details.reason,
        exitCode: details.exitCode,
      });
      void lifecycle.fail(
        "NeoRead 界面已停止",
        "可先导出诊断包，再重新打开 NeoRead。",
      );
    });
    window.webContents.on("did-fail-load", (_event, code) =>
      diagnostics.logs.record("desktop", {
        level: "error",
        event: "renderer.load_failed",
        code,
      }),
    );
    // Let the renderer handle reading shortcuts; editable fields keep native undo.
    window.webContents.on("before-input-event", (_event, input) => {
      const shortcut = {
        code: input.code,
        key: input.key,
        metaKey: input.meta,
        ctrlKey: input.control,
        shiftKey: input.shift,
        altKey: input.alt,
        isComposing: input.isComposing,
      };
      const tabCommand = documentTabCommand(shortcut);
      window.webContents.setIgnoreMenuShortcuts(
        input.type === "keyDown" &&
          ((tabCommand !== null &&
            (documentTabActive || tabCommand.type === "reopen")) ||
            annotationUndoShortcut(shortcut) ||
            ((input.meta || input.control) &&
              !input.shift &&
              !input.alt &&
              input.key.toLowerCase() === "f") ||
            zoomCommand(shortcut) !== null),
      );
    });
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event, target) => {
      if (new URL(target).origin !== url) event.preventDefault();
    });
    window.webContents.on("will-attach-webview", (event) =>
      event.preventDefault(),
    );
    async function reveal() {
      await window.loadURL(
        `${url}/${!activeLibrary ? "?libraryRecovery=1" : ""}#token=${serverToken}`,
      );
      const feedback = startupWindow;
      await feedback?.waitForMinimumDisplay();
      let exitStartup:
        Awaited<ReturnType<typeof prepareStartupExit>> | undefined;
      const canShow = () => !lifecycle.closing && !window.isDestroyed();
      if (canShow() && feedback && !feedback.nativeWindow.isDestroyed()) {
        try {
          // Paint the same loading surface over the real renderer before showing
          // it; a transparent native window would expose the desktop instead.
          window.setBounds(feedback.nativeWindow.getNormalBounds());
          exitStartup = await prepareStartupExit(feedback.nativeWindow, window);
        } catch (error) {
          if (canShow())
            diagnostics.record("startup.exit_prepare_failed", error);
        }
      }
      const visible = canShow();
      if (visible) {
        if (
          feedback &&
          !feedback.nativeWindow.isDestroyed() &&
          feedback.nativeWindow.isMaximized()
        )
          window.maximize();
        window.show();
      }
      disposeStartup();
      try {
        await exitStartup?.(visible);
      } catch (error) {
        if (canShow()) diagnostics.record("startup.exit_failed", error);
      }
      startupStage("startup.renderer_loaded");
    }
    async function importPaths(paths: string[], folder = "") {
      const documents: string[] = [];
      for (const path of paths) {
        if (!documentFile.test(path)) continue;
        const data = await readFile(path);
        const name = path.split(/[\\/]/).pop()!;
        const form = new FormData();
        if (folder.startsWith("smart:"))
          form.append("smartCategory", folder.slice(6));
        else if (folder)
          form.append(
            "folder",
            folder.startsWith("folder:") ? folder.slice(7) : folder,
          );
        form.append("file", new Blob([data]), name);
        const response = await fetch(`${url}/api/documents`, {
          method: "POST",
          headers: { Authorization: `Bearer ${serverToken}` },
          body: form,
        });
        if (!response.ok) {
          const failure = await response.json();
          throw new Error(failure.error);
        } else documents.push((await response.json()).id);
      }
      main?.webContents.send("neoread:library-changed");
      return documents;
    }
    async function openFiles(paths: string[]) {
      if (!activeLibrary || !paths.length) return;
      const opened = { documents: [] as string[] };
      try {
        for (const path of paths) {
          const documents = await importPaths([path]);
          opened.documents.push(...documents);
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        diagnostics.logs.record("desktop", {
          level: "error",
          event: "open_with.import_failed",
          count: paths.length,
          errorCode: ["EPERM", "EACCES", "EBUSY", "ENOENT"].includes(code || "")
            ? code
            : "import",
        });
        dialog.showErrorBox("导入失败", (error as Error).message);
      }
      if (!opened.documents.length) return;
      if (!lifecycle.closing) files.send(opened);
    }
    return { window, reveal, importPaths, openFiles };
  }
  return {
    get main() {
      return main;
    },
    focus,
    disposeStartup,
    createMain,
    openLink,
    openExternal,
    takeLinks: links.take,
    takeOpenedFiles: files.take,
    setAppearance,
    setDocumentTabActive(active: unknown) {
      if (typeof active !== "boolean") throw new Error("Invalid tab state");
      documentTabActive = active;
    },
  };
}
