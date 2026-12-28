import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { startupAnimationScript } from "./startup-animation";
import { afterEach, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({
  options: {} as any,
  window: undefined as any,
  overlay: undefined as any,
}));
vi.mock("electron", () => ({
  screen: {
    getDisplayMatching: () => ({
      workArea: { x: 0, y: 0, width: 1920, height: 1080 },
    }),
  },
  nativeTheme: { shouldUseDarkColors: true },
  WebContentsView: class {
    setBounds = vi.fn();
    setBackgroundColor = vi.fn();
    webContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler: vi.fn(),
      executeJavaScript: vi.fn(async () => {}),
      loadURL: vi.fn(async () => {}),
      isDestroyed: () => false,
      close: vi.fn(() => this.webContents.emit("destroyed")),
      focus: vi.fn(),
    });
    constructor(readonly options: unknown) {
      state.overlay = this;
    }
  },
  BrowserWindow: class extends EventEmitter {
    contentView = Object.assign(new EventEmitter(), {
      addChildView: vi.fn(),
      removeChildView: vi.fn(),
      getBounds: vi.fn(() => ({ x: 0, y: 0, width: 1200, height: 800 })),
    });
    webContents = { focus: vi.fn() };
    maximize = vi.fn();
    show = vi.fn();
    isVisible = () => false;
    isFocused = vi.fn(() => true);
    destroyed = false;
    destroy = vi.fn(() => {
      this.destroyed = true;
      this.emit("closed");
    });
    isDestroyed = () => this.destroyed;
    constructor(options: unknown) {
      super();
      state.options = options;
      state.window = this;
    }
  },
}));
import { createStartupWindow } from "./startup-window";
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
it.each(["darwin", "linux", "win32"])(
  "keeps the native controls on the same window on %s",
  async (platform) => {
    vi.stubGlobal(
      "process",
      Object.create(process, { platform: { value: platform } }),
    );
    const startup = createStartupWindow(vi.fn());
    await startup.load();
    expect(state.options.titleBarStyle).toBe(
      platform === "darwin" ? "hidden" : undefined,
    );
    expect(state.options.trafficLightPosition).toEqual(
      platform === "darwin" ? { x: 20, y: 14 } : undefined,
    );
    await startup.fade();
    startup.dispose();
    expect(state.window.show).toHaveBeenCalledOnce();
    expect(state.window.destroy).not.toHaveBeenCalled();
  },
);
it("keeps the first ready frame visible for at least 500ms, but never delays cancellation", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const startup = createStartupWindow(vi.fn(), "dark");
  await startup.load();
  let finished = false;
  const wait = startup.waitForMinimumDisplay().then(() => {
    finished = true;
  });
  await vi.advanceTimersByTimeAsync(499);
  expect(finished).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await wait;
  expect(finished).toBe(true);
  startup.dispose();
  const next = createStartupWindow(vi.fn());
  await next.load();
  const pending = next.waitForMinimumDisplay();
  await Promise.resolve();
  next.dispose();
  await pending;
  expect(vi.getTimerCount()).toBe(0);
});
it("uses the saved appearance rather than the opposite OS theme", async () => {
  const light = createStartupWindow(vi.fn(), "light");
  await light.load();
  expect(state.options.backgroundColor).toBe("#ffffff");
  expect(
    decodeURIComponent(state.overlay.webContents.loadURL.mock.calls[0][0]),
  ).toContain('data-startup-theme="light"');
  light.dispose();
  const dark = createStartupWindow(vi.fn(), "dark");
  await dark.load();
  expect(state.options.backgroundColor).toBe("#211e21");
  expect(
    decodeURIComponent(state.overlay.webContents.loadURL.mock.calls[0][0]),
  ).toContain('data-startup-theme="dark"');
  dark.dispose();
});
it("starts the 500ms interval only after content paint, including delayed paints", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const startup = createStartupWindow(vi.fn());
  let paint!: () => void;
  state.overlay.webContents.executeJavaScript.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        paint = resolve;
      }),
  );
  let loaded = false;
  const load = startup.load().then(() => {
    loaded = true;
  });
  await vi.advanceTimersByTimeAsync(1000);
  expect(loaded).toBe(false);
  paint();
  await load;
  let switched = false;
  const minimum = startup.waitForMinimumDisplay().then(() => {
    switched = true;
  });
  await vi.advanceTimersByTimeAsync(499);
  expect(switched).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await minimum;
  expect(switched).toBe(true);
  startup.dispose();
});
it("cancels first-paint waiting when the window is closed", async () => {
  const startup = createStartupWindow(vi.fn());
  state.overlay.webContents.executeJavaScript.mockImplementation(
    () => new Promise(() => {}),
  );
  const loading = startup.load();
  const rejected = expect(loading).rejects.toThrow("Startup window closed");
  state.window.destroy();
  await rejected;
});
it("loads local feedback without a server or preload and preserves close cancellation", async () => {
  const quit = vi.fn();
  const startup = createStartupWindow(quit);
  await startup.load();
  expect(state.overlay.options.webPreferences).toEqual({
    backgroundThrottling: false,
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
  });
  const html = decodeURIComponent(
    state.overlay.webContents.loadURL.mock.calls[0][0],
  );
  expect(html).toContain("正在启动 NeoRead");
  const hash = createHash("sha256")
    .update(startupAnimationScript)
    .digest("base64");
  expect(html).toContain(`script-src 'sha256-${hash}'`);
  expect(html).not.toContain("script-src 'unsafe-inline'");
  expect(html).toContain("prefers-reduced-motion");
  expect(state.options.webPreferences.preload).toMatch(/preload\.cjs$/);
  await startup.load();
  expect(state.overlay.webContents.loadURL).toHaveBeenCalledOnce();
  state.window.destroy();
  expect(quit).not.toHaveBeenCalled();
  expect(state.overlay.webContents.close).toHaveBeenCalledOnce();
});

it("restores a maximized window on a remaining display", () => {
  const startup = createStartupWindow(vi.fn(), "system", {
    bounds: { x: -2000, y: 200, width: 1440, height: 940 },
    maximized: true,
  });
  expect(state.options).toMatchObject({
    x: 0,
    y: 140,
    width: 1440,
    height: 940,
  });
  expect(state.window.maximize).toHaveBeenCalledOnce();
  expect(state.window.maximize.mock.invocationCallOrder[0]).toBeLessThan(
    state.window.show.mock.invocationCallOrder[0],
  );
  startup.dispose();
});

it("resizes the overlay in place and releases only its renderer after the fade", async () => {
  const startup = createStartupWindow(vi.fn(), "sepia", {
    bounds: { x: 30, y: 40, width: 1100, height: 720 },
    maximized: false,
  });
  const { window, overlay, options } = state;
  expect(options).toMatchObject({ x: 30, y: 40, width: 1100, height: 720 });
  expect(window.maximize).not.toHaveBeenCalled();
  expect(window.show).toHaveBeenCalledOnce();
  expect(window.contentView.addChildView).toHaveBeenCalledWith(overlay);
  expect(overlay.setBackgroundColor).toHaveBeenCalledWith("#00000000");
  window.contentView.getBounds.mockReturnValue({ width: 1500, height: 980 });
  window.contentView.emit("bounds-changed");
  expect(overlay.setBounds).toHaveBeenLastCalledWith({
    x: 0,
    y: 0,
    width: 1500,
    height: 980,
  });
  await startup.load();
  await startup.fade();
  expect(overlay.webContents.executeJavaScript).toHaveBeenCalledTimes(2);
  startup.dispose();
  startup.dispose();
  expect(window.contentView.listenerCount("bounds-changed")).toBe(0);
  expect(window.contentView.removeChildView).toHaveBeenCalledWith(overlay);
  expect(overlay.webContents.close).toHaveBeenCalledOnce();
  expect(window.webContents.focus).toHaveBeenCalledOnce();
  expect(window.destroy).not.toHaveBeenCalled();
  expect(window.show).toHaveBeenCalledOnce();
});

it("does not steal foreground focus when finishing in the background", async () => {
  const startup = createStartupWindow(vi.fn());
  await startup.load();
  state.window.isFocused.mockReturnValue(false);
  startup.dispose();
  expect(state.window.webContents.focus).not.toHaveBeenCalled();
});

it("rejects a crashed startup renderer and releases resources on native close", async () => {
  const quit = vi.fn();
  const startup = createStartupWindow(quit);
  const pending = startup.load();
  state.overlay.webContents.emit("render-process-gone");
  await expect(pending).rejects.toThrow("Startup renderer exited");
  state.window.destroy();
  expect(state.overlay.webContents.close).toHaveBeenCalledOnce();
  expect(quit).toHaveBeenCalledOnce();
});
