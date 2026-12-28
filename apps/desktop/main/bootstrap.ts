import { app, dialog } from "electron";
import { claimInstance } from "./app-lifecycle";
import { join } from "node:path";
import { devIsolation } from "./dev-isolation";
import { openStartupCache } from "./startup-appearance-cache";
import { createStartupWindow } from "./startup-window";

type DesktopModule = Pick<typeof import("./index"), "startDesktop">;

/** Keep business modules out of the path to the first loading-window frame. */
export async function bootstrapDesktop(loadDesktop: () => DesktopModule) {
  const startedAt = performance.now();
  const entryMs = Math.round(process.uptime() * 1000);
  const isolation = devIsolation({
    isPackaged: app.isPackaged,
    env: process.env,
  });
  if (isolation.userDataDirectory)
    app.setPath(
      "userData",
      join(app.getPath("appData"), isolation.userDataDirectory),
    );
  const instance = claimInstance();
  if (!instance) return;
  let cancelled = false;
  const onQuit = () => {
    cancelled = true;
  };
  app.on("before-quit", onQuit);
  const detach = () => {
    app.removeListener("before-quit", onQuit);
    instance.detach();
  };
  let startup: ReturnType<typeof createStartupWindow> | undefined;
  try {
    const cache = openStartupCache(app.getPath("userData"));
    await app.whenReady();
    if (cancelled) return;
    startup = createStartupWindow(
      () => app.quit(),
      cache.appearance,
      cache.placement,
    );
    await startup.load();
    if (cancelled) return;
    const desktop = loadDesktop();
    desktop.startDesktop({
      startup,
      cache,
      startedAt,
      entryMs,
      registerProtocol: isolation.registerProtocol,
      queued: instance.queued,
    });
  } catch {
    if (!cancelled) {
      dialog.showErrorBox(
        "NeoRead 无法启动",
        "请重新打开应用；若仍无法启动，请重新安装。",
      );
      app.quit();
    }
    if (startup && !startup.nativeWindow.isDestroyed())
      startup.nativeWindow.destroy();
  } finally {
    detach();
  }
}
