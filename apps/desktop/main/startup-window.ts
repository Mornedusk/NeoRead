import { join } from "node:path";
import { fadeStartup, waitForPaint } from "./startup-exit";
import { BrowserWindow, WebContentsView, nativeTheme, screen } from "electron";
import { createHash } from "node:crypto";
import { createStartupHTML, startupAnimationScript } from "./startup-animation";
import type { StartupAppearance, Placement } from "./startup-appearance-cache";

declare const NEOREAD_STARTUP_ASSETS: Parameters<typeof createStartupHTML>[0];

// Independent of Go, user data and the application bundle. No preload or IPC.
export function createStartupWindow(
  onClose: () => void,
  appearance: StartupAppearance = "system",
  placement?: Placement,
) {
  const dark =
    appearance === "dark" ||
    (appearance === "system" && nativeTheme.shouldUseDarkColors);
  nativeTheme.themeSource = appearance === "sepia" ? "light" : appearance;
  let restored: Electron.Rectangle | undefined;
  if (placement) {
    const { bounds } = placement;
    const area = screen.getDisplayMatching(bounds).workArea;
    const width = Math.min(bounds.width, area.width);
    const height = Math.min(bounds.height, area.height);
    restored = {
      width,
      height,
      x: Math.max(area.x, Math.min(bounds.x, area.x + area.width - width)),
      y: Math.max(area.y, Math.min(bounds.y, area.y + area.height - height)),
    };
  }
  const webPreferences = {
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
  };
  const window = new BrowserWindow({
    show: false,
    width: 1440,
    height: 940,
    ...restored,
    minWidth: 1000,
    minHeight: 660,
    title: "NeoRead",
    backgroundColor: dark ? "#211e21" : "#ffffff",
    autoHideMenuBar: true,
    ...(process.platform === "darwin" && {
      titleBarStyle: "hidden" as const,
      trafficLightPosition: { x: 20, y: 14 },
    }),
    webPreferences: {
      ...webPreferences,
      preload: join(__dirname, "preload.cjs"),
    },
  });
  // Only the overlay loads the data URL. The application renderer
  // navigates once, after the server and its preferences are ready.
  const overlay = new WebContentsView({
    webPreferences: { ...webPreferences, backgroundThrottling: false },
  });
  overlay.setBackgroundColor("#00000000");
  const contents = overlay.webContents;
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (event) => event.preventDefault());
  const container = window.contentView;
  const resize = () => {
    const { width, height } = container.getBounds();
    overlay.setBounds({ x: 0, y: 0, width, height });
  };
  container.addChildView(overlay);
  container.on("bounds-changed", resize);
  resize();
  if (placement?.maximized) window.maximize();
  if (!window.isVisible()) window.show();
  contents.focus();

  let visibleAt: number | undefined;
  let cancelMinimum: (() => void) | undefined;
  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    cancelMinimum?.();
    window.removeListener("closed", dispose);
    if (!window.isDestroyed()) {
      container.removeListener("bounds-changed", resize);
      container.removeChildView(overlay);
      if (window.isFocused()) window.webContents.focus();
    }
    if (!contents.isDestroyed()) contents.close();
  }
  window.once("closed", dispose);
  window.once("closed", onClose);
  let loaded: Promise<void> | undefined;
  async function load() {
    const html = startupHTML.replace(
      '<html lang="zh-CN">',
      `<html lang="zh-CN" data-startup-theme="${dark ? "dark" : "light"}">`,
    );
    const cancelled = new Promise<never>((_, reject) => {
      contents.once("destroyed", () =>
        reject(new Error("Startup window closed")),
      );
      contents.once("render-process-gone", () =>
        reject(new Error("Startup renderer exited")),
      );
    });
    await Promise.race([
      cancelled,
      contents
        .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
        .then(() =>
          contents.executeJavaScript(`(${waitForPaint.toString()})(false)`),
        ),
    ]);
    visibleAt = performance.now();
    // The application lifecycle takes over window-all-closed after bootstrap.
    window.removeListener("closed", onClose);
  }
  return {
    nativeWindow: window,
    load: () => (loaded ??= load()),
    async waitForMinimumDisplay() {
      if (!loaded) throw new Error("Startup page not loaded");
      await loaded;
      if (disposed) return;
      const remaining = 500 - (performance.now() - visibleAt!);
      if (remaining <= 0) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          cancelMinimum = undefined;
          resolve();
        }, remaining);
        cancelMinimum = () => {
          clearTimeout(timer);
          cancelMinimum = undefined;
          resolve();
        };
      });
    },
    async fade() {
      if (disposed) return;
      await contents.executeJavaScript(`(${fadeStartup.toString()})()`);
    },
    dispose,
  };
}

// Assets are embedded by esbuild; tests can render the static fallback too.
const assets =
  typeof NEOREAD_STARTUP_ASSETS === "undefined"
    ? { fontDataURL: "", logoLightDataURL: "", logoDarkDataURL: "" }
    : NEOREAD_STARTUP_ASSETS;
const scriptHash = createHash("sha256")
  .update(startupAnimationScript)
  .digest("base64");
const policy = `default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; script-src 'sha256-${scriptHash}'; base-uri 'none'; form-action 'none'`;
export const startupHTML = createStartupHTML(assets).replace(
  "<head>",
  `<head><meta http-equiv="Content-Security-Policy" content="${policy}">`,
);
