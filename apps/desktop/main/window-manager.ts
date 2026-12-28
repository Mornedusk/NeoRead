import { dialog, nativeTheme, session, shell } from "electron";
import { readFile } from "node:fs/promises";
import { startupAppearance } from "../startup-appearance";
import type { openStartupCache } from "./startup-appearance-cache";
import { waitForPaint } from "./startup-exit";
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
  const window = startup.nativeWindow;
  let documentTabActive = false;
  function focus() {
    if (window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    if (!window.isVisible()) window.show();
    window.focus();
  }
  // Until preload claims a channel, preserve arrivals in order.
  function inbox<T>(channel: string) {
    let claimed = false;
    const queue: T[] = [];
    return {
      send(value: T) {
        if (claimed && !window.isDestroyed())
          window.webContents.send(channel, value);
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
    window.setBackgroundColor(windowBackground(appearance, palettes));
  }

  async function prepareMain(connection: Connection, lifecycle: AppLifecycle) {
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

    if (lifecycle.closing || window.isDestroyed()) return;
    diagnostics.setSettings(preferences);
    const appearance =
      typeof preferences === "object" &&
      preferences !== null &&
      "appearance" in preferences
        ? preferences.appearance
        : undefined;
    applyAppearance(appearance);
    startupStage("startup.preferences_ready");
    window.setBackgroundColor(windowBackground(appearance, preferences));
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
      const fragment = new URLSearchParams({
        token: serverToken,
        appearance: JSON.stringify(startupAppearance(preferences)),
      });
      await window.loadURL(
        `${url}/${!activeLibrary ? "?libraryRecovery=1" : ""}#${fragment}`,
      );
      if (lifecycle.closing || window.isDestroyed()) return;
      // The renderer installs its close handler during module initialization.
      // Closing before navigation completes must never wait for a flush reply.
      lifecycle.bindClose(() =>
        cache
          .savePlacement({
            bounds: window.getNormalBounds(),
            maximized: window.isMaximized(),
          })
          .catch((error) =>
            diagnostics.record("startup.placement_cache_failed", error),
          ),
      );
      // Apply this to the navigated renderer. A preference on the initial
      // about:blank page can leave the new page without frames while occluded.
      const contents = window.webContents;
      contents.setBackgroundThrottling(false);
      try {
        await Promise.all([
          startup.waitForMinimumDisplay(),
          contents.executeJavaScript(`(${waitForPaint.toString()})(true)`),
        ]);
        if (!lifecycle.closing && !window.isDestroyed()) {
          startupStage("startup.renderer_painted");
          await startup.fade().catch((error) => {
            if (!lifecycle.closing)
              diagnostics.record("startup.exit_failed", error);
          });
        }
        startup.dispose();
      } finally {
        if (!window.isDestroyed()) contents.setBackgroundThrottling(true);
      }
      if (!lifecycle.closing) startupStage("startup.renderer_loaded");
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
      if (!window.isDestroyed())
        window.webContents.send("neoread:library-changed");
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
    return { reveal, importPaths, openFiles };
  }
  return {
    main: window,
    focus,
    prepareMain,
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
