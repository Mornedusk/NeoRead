import type { DesktopBridge } from "../bridge";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { startupAppearanceFromHash } from "../startup-appearance";

// Exercise the real main-process close/flush handlers; only OS boundaries are fake.
let app: EventEmitter & {
  quit: () => void;
  relaunch: ReturnType<typeof vi.fn>;
};
class TestWindow extends EventEmitter {
  destroyed = false;
  webContents = Object.assign(new EventEmitter(), {
    mainFrame: { url: "http://127.0.0.1:1234/" },
    send: vi.fn(),
    setBackgroundThrottling: vi.fn(),
    setIgnoreMenuShortcuts: vi.fn(),
    executeJavaScript: () => waitForFrame(),
    setWindowOpenHandler() {},
  });
  isDestroyed() {
    return this.destroyed;
  }
  async loadURL(url: string) {
    await loadURL(url);
  }
  show = vi.fn();
  hide = vi.fn();
  getNormalBounds = () => ({ x: 50, y: 60, width: 1440, height: 940 });
  isMaximized = vi.fn(() => false);
  setBackgroundColor = vi.fn();
  maximize = vi.fn();
  focus = vi.fn();
  isMinimized = () => false;
  isVisible = () => true;
  close() {
    if (this.destroyed) return;
    let prevented = false;
    this.emit("close", {
      preventDefault() {
        prevented = true;
      },
    });
    if (!prevented) this.destroy();
  }
  destroy() {
    this.destroyed = true;
    this.emit("closed");
    if (!auxiliaryWindowOpen && !quittingWindows) app.emit("window-all-closed");
  }
}
let window: TestWindow;
let savePlacement: ReturnType<typeof vi.fn<() => Promise<void>>>;
let dispose: ReturnType<typeof vi.fn>;
let minimumDisplay: ReturnType<typeof vi.fn>;
let finishMinimum: () => void;
let waitForFrame: ReturnType<typeof vi.fn<() => Promise<void>>>;
let exitAnimation: ReturnType<typeof vi.fn>;
let finishFrame: () => void;
let auxiliaryWindowOpen = false;
let quittingWindows = false;
let ipc: EventEmitter;
let handlers: Map<string, (...args: any[]) => any>;
let migrate: ReturnType<typeof vi.fn>;
let stop: ReturnType<typeof vi.fn>;
let serverSpawn: ReturnType<typeof vi.fn>;
let libraryDirectory: ReturnType<typeof vi.fn>;
let openProxy: ReturnType<typeof vi.fn>;
let diagnosticLog: ReturnType<typeof vi.fn>;
let diagnostics: {
  record: ReturnType<typeof vi.fn>;
  failure: ReturnType<typeof vi.fn>;
};
let validate: ReturnType<typeof vi.fn>;
let saveLocation: ReturnType<typeof vi.fn>;
let recoveryStart: ReturnType<typeof vi.fn>;
let loadURL = vi.fn<(url: string) => void>();
let showMessageBox: ReturnType<typeof vi.fn>;
let showOpenDialog: ReturnType<typeof vi.fn>;
const event = () => ({
  sender: window.webContents,
  senderFrame: window.webContents.mainFrame,
});
const move = () => handlers.get("neoread:move-library")!(event());
async function launchDesktop() {
  // Relaunch scenarios share the Electron mock, but each process owns one lifecycle.
  app.removeAllListeners();
  const { createStartupWindow } = await import("./startup-window");
  const { startDesktop } = await import("./index");
  startDesktop({
    startup: createStartupWindow(() => app.quit()),
    cache: {
      appearance: "system",
      placement: undefined,
      saveAppearance: vi.fn(async () => {}),
      savePlacement,
    },
    startedAt: performance.now(),
    entryMs: 1,
    registerProtocol: true,
    queued: [],
  });
}

beforeEach(async ({ task }) => {
  vi.resetModules();
  savePlacement = vi.fn(async () => {});
  dispose = vi.fn();
  exitAnimation = vi.fn(async () => {
    if (task.name.includes("animation fails")) throw new Error("fade failed");
  });
  waitForFrame = vi.fn(async () => {
    if (task.name.includes("failed renderer mount"))
      throw new Error("mount failed");
    if (task.name.includes("first application frame"))
      await new Promise<void>((resolve) => {
        finishFrame = resolve;
      });
  });
  minimumDisplay = vi.fn(() =>
    task.name.includes("during the minimum display interval")
      ? new Promise<void>((resolve) => {
          finishMinimum = resolve;
        })
      : Promise.resolve(),
  );

  vi.doMock("./startup-window", () => ({
    createStartupWindow: vi.fn(() => ({
      nativeWindow: (window = new TestWindow()),
      fade: exitAnimation,
      waitForMinimumDisplay: minimumDisplay,
      load: async () => {},
      dispose,
    })),
  }));
  loadURL = vi.fn();
  if (task.name.includes("closing during navigation"))
    loadURL.mockImplementation(() => new Promise(() => {}));
  validate = vi.fn().mockResolvedValue(undefined);
  saveLocation = vi.fn().mockResolvedValue(undefined);
  recoveryStart = vi
    .fn()
    .mockResolvedValue({ url: "http://127.0.0.1:1234", stop: vi.fn() });
  vi.doMock("./library-recovery-server", () => ({
    startLibraryRecoveryServer: recoveryStart,
  }));
  auxiliaryWindowOpen = false;
  quittingWindows = false;
  handlers = new Map();
  ipc = Object.assign(new EventEmitter(), {
    handle: (name: string, fn: (...args: any[]) => any) => {
      if (handlers.has(name)) throw new Error("Duplicate IPC handler");
      handlers.set(name, fn);
    },
  });
  app = Object.assign(new EventEmitter(), {
    isPackaged: true,
    getPath: () => "/userdata",
    whenReady: async () => {},
    requestSingleInstanceLock: () => true,
    setAsDefaultProtocolClient: vi.fn(),
    relaunch: vi.fn(),
    quit: () => {
      let prevented = false;
      app.emit("before-quit", {
        preventDefault() {
          prevented = true;
        },
      });
      if (!prevented) {
        quittingWindows = true;
        window?.close();
        quittingWindows = false;
      }
    },
  });
  showOpenDialog = vi
    .fn()
    .mockResolvedValue({ canceled: false, filePaths: ["/destination"] });
  showMessageBox = vi.fn().mockResolvedValue({ response: 0 });
  vi.doMock("electron", () => ({
    app,
    ipcMain: ipc,
    dialog: { showOpenDialog, showMessageBox, showErrorBox: vi.fn() },
    session: {
      defaultSession: {
        setProxy: async () => {},
        setPermissionRequestHandler() {},
      },
    },
    nativeTheme: {},
    shell: {},
  }));
  serverSpawn = vi.fn((_binary, _args, { env }) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      pid: 1234,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(() => {
        queueMicrotask(() => {
          child.emit("exit", null, "SIGKILL");
        });
        return true;
      }),
    });
    queueMicrotask(() => {
      if (task.name.includes("server exits before readiness"))
        child.emit("exit", 1);
      else
        child.stdout.write(
          JSON.stringify({
            url: "http://127.0.0.1:1234",
            token: env.NEOREAD_TOKEN,
          }) + "\n",
        );
    });
    return child;
  });
  vi.doMock("node:child_process", () => ({
    spawn: serverSpawn,
    execFile: vi.fn(),
  }));
  vi.doMock("node:fs/promises", () => ({
    readFile: vi.fn(),
    realpath: vi.fn(async (path: string) => path),
    lstat: async () => {
      throw Object.assign(new Error("absent"), { code: "ENOENT" });
    },
  }));
  stop = vi.fn().mockResolvedValue(undefined);
  migrate = vi.fn(
    async (
      _userData,
      _source,
      _target,
      _binary,
      shutdown: () => Promise<void>,
    ) => {
      await shutdown();
    },
  );
  libraryDirectory = vi.fn(async () => {
    if (task.name.startsWith("recovery:"))
      throw new Error("无法访问文献库（ENOENT）");
    return "/old/library";
  });
  vi.doMock("./library-location", () => ({
    libraryDirectory,
    validateLibraryDirectory: validate,
    saveLibraryDirectory: saveLocation,
    migrateLibrary: migrate,
    stopLibraryServer: stop,
  }));
  openProxy = vi.fn().mockResolvedValue({
    activeEnvironment: {},
    activeSettings: {},
    stop() {},
  });
  vi.doMock("./proxy-settings", () => ({
    ProxySettingsService: {
      open: openProxy,
    },
    electronProxyConfiguration: () => ({}),
  }));
  diagnostics = {
    record: vi.fn(),
    failure: vi.fn().mockResolvedValue(undefined),
  };
  diagnosticLog = vi.fn();
  vi.doMock("./diagnostic-service", () => ({
    startDiagnosticService: () => ({
      directory: "/logs",
      logs: { secrets: [], sessionId: "test", record: diagnosticLog },
      ...diagnostics,
      setSettings() {},
      receive: vi.fn(),
      export: vi.fn(),
    }),
  }));
  vi.doMock("./clipboard", () => ({
    writeClipboardText: vi.fn(),
    writeClipboardImage: vi.fn(),
  }));
  vi.doMock("./command-line", () => ({
    commandLineStatus: vi.fn(),
    setCommandLine: vi.fn(),
  }));
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation(async () => Response.json({})),
  );
  vi.stubGlobal(
    "process",
    Object.assign(Object.create(process), {
      execPath: "/applications/NeoRead/NeoRead.exe",
      resourcesPath: "/resources",
      on: vi.fn(),
    }),
  );
  await launchDesktop();
  if (task.name.includes("closing during navigation")) {
    await vi.waitFor(() => expect(loadURL).toHaveBeenCalledOnce());
    return;
  }
  if (task.name.includes("first application frame")) {
    await vi.waitFor(() => expect(waitForFrame).toHaveBeenCalledOnce());
    return;
  }
  if (task.name.includes("during the minimum display interval")) {
    await vi.waitFor(() => expect(minimumDisplay).toHaveBeenCalledOnce());
    return;
  }
  if (
    task.name.includes("server exits before readiness") ||
    task.name.includes("failed renderer mount")
  ) {
    await vi.waitFor(() => expect(diagnostics.failure).toHaveBeenCalledOnce());
    return;
  }
  await vi.waitFor(() => expect(exitAnimation).toHaveBeenCalledOnce());
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps local engine preferences under the desktop user profile", () => {
  expect(serverSpawn.mock.calls[0][2].env.NEOREAD_ENGINE_DIR).toBe(
    join("/userdata", "local-engine"),
  );
});

it("only lets the main frame choose a single local harness executable", async () => {
  const choose = handlers.get("neoread:choose-harness-file")!;
  expect(() => choose({ ...event(), senderFrame: {} })).toThrow();
  expect(showOpenDialog).not.toHaveBeenCalled();
  showOpenDialog
    .mockResolvedValueOnce({ canceled: true, filePaths: [] })
    .mockResolvedValueOnce({
      canceled: false,
      filePaths: ["/my tools/claude"],
    });
  expect(await choose(event())).toBeNull();
  expect(await choose(event())).toBe("/my tools/claude");
  expect(showOpenDialog).toHaveBeenCalledWith(
    window,
    expect.objectContaining({
      properties: ["openFile"],
      filters:
        process.platform === "win32"
          ? [expect.objectContaining({ extensions: ["exe", "cmd", "bat"] })]
          : undefined,
    }),
  );
});

it("waits for flushed reading data, then copies once despite repeated quit events", async () => {
  let complete!: () => void;
  migrate.mockImplementation(async (_u, _s, _d, _b, shutdown) => {
    await shutdown();
    await new Promise<void>((resolve) => {
      complete = resolve;
    });
  });
  const result = move();
  await vi.waitFor(() =>
    expect(window.webContents.send).toHaveBeenCalledWith("neoread:flush", 1),
  );
  expect(migrate).not.toHaveBeenCalled();
  ipc.emit("neoread:flushed", event(), 1, { ok: true });
  await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
  app.quit();
  ipc.emit("neoread:flushed", event(), 1, { ok: true });
  expect(migrate).toHaveBeenCalledOnce();
  expect(app.relaunch).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(complete).toBeTypeOf("function"));
  vi.useFakeTimers();
  window.emit("unresponsive");
  await vi.advanceTimersByTimeAsync(30000);
  expect(window.destroyed).toBe(false);
  complete();
  expect(await result).toBe(true);
  expect(migrate).toHaveBeenCalledWith(
    "/userdata",
    "/old/library",
    join("/destination", "NeoRead Library"),
    expect.any(String),
    expect.any(Function),
  );
  expect(app.relaunch).toHaveBeenCalledOnce();
});

it("cancels migration after a save failure and allows returning to reading", async () => {
  const result = move();
  await vi.waitFor(() =>
    expect(window.webContents.send).toHaveBeenCalledWith("neoread:flush", 1),
  );
  ipc.emit("neoread:flushed", event(), 1, { ok: false, error: "save failed" });
  expect(await result).toBe(false);
  expect(migrate).not.toHaveBeenCalled();
  expect(app.relaunch).not.toHaveBeenCalled();
  expect(showMessageBox).toHaveBeenCalledWith(
    window,
    expect.objectContaining({ message: "阅读数据尚未保存" }),
  );
  showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
  expect(await move()).toBe(false);
  expect(showOpenDialog).toHaveBeenCalledTimes(2);
});

it("reopens the old library after shutdown or copy fails", async () => {
  stop.mockRejectedValueOnce(new Error("shutdown failed"));
  const result = move();
  await vi.waitFor(() =>
    expect(window.webContents.send).toHaveBeenCalledWith("neoread:flush", 1),
  );
  ipc.emit("neoread:flushed", event(), 1, { ok: true });
  expect(await result).toBe(false);
  expect(showMessageBox).toHaveBeenCalledWith(
    window,
    expect.objectContaining({
      message: "文献库迁移失败",
      detail: expect.stringContaining("原文献库已保留"),
    }),
  );
  expect(saveLocation).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(app.relaunch).toHaveBeenCalledOnce());
  expect(stop).toHaveBeenCalledOnce();
  expect(serverSpawn.mock.results[0].value.kill).toHaveBeenCalledOnce();
});

it("does not close the reader when the native confirmation is cancelled", async () => {
  showMessageBox.mockResolvedValueOnce({ response: 1 });
  expect(await move()).toBe(false);
  expect(window.webContents.send).not.toHaveBeenCalledWith("neoread:flush", 1);
  expect(migrate).not.toHaveBeenCalled();
});

it.each(["/destination?question", "/parent?question/destination"])(
  "rejects an unsafe library path before confirming or closing: %s",
  async (selected) => {
    showOpenDialog.mockResolvedValueOnce({
      canceled: false,
      filePaths: [selected],
    });
    // A missing path guard must fail the test without waiting for a flush.
    showMessageBox.mockResolvedValueOnce({ response: 1 });
    await expect(move()).rejects.toThrow("文献库路径不能包含 ?");
    expect(showMessageBox).not.toHaveBeenCalled();
    expect(window.webContents.send).not.toHaveBeenCalledWith(
      "neoread:flush",
      1,
    );
    expect(stop).not.toHaveBeenCalled();
    expect(migrate).not.toHaveBeenCalled();
    expect(app.relaunch).not.toHaveBeenCalled();
    expect(handlers.get("neoread:library-location")!(event())).toBe(
      "/old/library",
    );

    showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
    expect(await move()).toBe(false);
    expect(showOpenDialog).toHaveBeenCalledTimes(2);
  },
);

const importLibrary = () => handlers.get("neoread:import-library")!(event());

it.each([
  ["import", "/applications/NeoRead", importLibrary],
  ["import", "/applications", importLibrary],
  ["import", "/applications/NeoRead/old-library", importLibrary],
  ["move", "/applications/NeoRead", move],
])(
  "%s rejects an unsafe destination selected at %s",
  async (_, selected, choose) => {
    showOpenDialog.mockResolvedValueOnce({
      canceled: false,
      filePaths: [selected],
    });
    // Fail without waiting for a close/flush if the guard is ever removed.
    showMessageBox.mockResolvedValueOnce({ response: 1 });
    await expect(choose()).rejects.toThrow("安装目录");
    expect(validate).not.toHaveBeenCalled();
    expect(showMessageBox).not.toHaveBeenCalled();
    expect(window.webContents.send).not.toHaveBeenCalledWith(
      "neoread:flush",
      1,
    );
    expect(stop).not.toHaveBeenCalled();
    expect(migrate).not.toHaveBeenCalled();
    expect(saveLocation).not.toHaveBeenCalled();
    expect(app.relaunch).not.toHaveBeenCalled();
  },
);

it("validates an imported library before shutdown and saves only after flush", async () => {
  const result = importLibrary();
  await vi.waitFor(() =>
    expect(window.webContents.send).toHaveBeenCalledWith("neoread:flush", 1),
  );
  expect(validate).toHaveBeenCalledOnce();
  expect(saveLocation).not.toHaveBeenCalled();
  ipc.emit("neoread:flushed", event(), 1, { ok: true });
  expect(await result).toBe(true);
  expect(stop).toHaveBeenCalledOnce();
  expect(validate).toHaveBeenCalledTimes(2);
  expect(saveLocation).toHaveBeenCalledWith("/userdata", "/destination");
  expect(migrate).not.toHaveBeenCalled();
  expect(app.relaunch).toHaveBeenCalledOnce();
});
it("keeps the original configuration when import validation fails", async () => {
  validate.mockRejectedValueOnce(new Error("不是有效的文献库"));
  await expect(importLibrary()).rejects.toThrow("不是有效的文献库");
  expect(saveLocation).not.toHaveBeenCalled();
  expect(stop).not.toHaveBeenCalled();
  expect(app.relaunch).not.toHaveBeenCalled();
});
it("keeps the original configuration when imported library changes before switching", async () => {
  validate
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error("文献库已被其他实例打开"));
  const result = importLibrary();
  await vi.waitFor(() =>
    expect(window.webContents.send).toHaveBeenCalledWith("neoread:flush", 1),
  );
  ipc.emit("neoread:flushed", event(), 1, { ok: true });
  expect(await result).toBe(false);
  expect(saveLocation).not.toHaveBeenCalled();
});
it("recovery: opens settings without starting a library and can import an existing library", async () => {
  expect(recoveryStart).toHaveBeenCalledOnce();
  expect(loadURL).toHaveBeenCalledWith(
    expect.stringContaining("?libraryRecovery=1"),
  );
  expect(fetch).not.toHaveBeenCalled();
  expect(handlers.get("neoread:library-warning")!(event())).toContain("ENOENT");
  expect(await move()).toBe(false);
  const result = importLibrary();
  await vi.waitFor(() =>
    expect(window.webContents.send).toHaveBeenCalledWith("neoread:flush", 1),
  );
  ipc.emit("neoread:flushed", event(), 1, { ok: true });
  expect(await result).toBe(true);
  expect(stop).not.toHaveBeenCalled();
  expect(saveLocation).toHaveBeenCalledWith("/userdata", "/destination");
  expect(app.relaunch).toHaveBeenCalledOnce();
});
it("recovery: restart retries without replacing the saved library", async () => {
  handlers.get("neoread:restart")!(event());
  ipc.emit("neoread:flushed", event(), 1, { ok: true });
  expect(saveLocation).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(app.relaunch).toHaveBeenCalledOnce());
});

it("can select a replacement when the active library directory has disappeared", async () => {
  const { realpath } = await import("node:fs/promises");
  vi.mocked(realpath).mockImplementation(async (directory) => {
    if (directory === "/old/library") throw new Error("ENOENT");
    return String(directory);
  });
  showMessageBox.mockResolvedValueOnce({ response: 1 });
  expect(await importLibrary()).toBe(false);
  expect(validate).toHaveBeenCalledWith("/destination", expect.any(String));
  expect(saveLocation).not.toHaveBeenCalled();
});

it("exits after saving the main window even with an auxiliary window open", async () => {
  auxiliaryWindowOpen = true;
  const quit = vi.spyOn(app, "quit");
  window.close();
  expect(window.hide).toHaveBeenCalledOnce();
  expect(stop).not.toHaveBeenCalled();
  expect(quit).not.toHaveBeenCalled();
  ipc.emit("neoread:flushed", event(), 1, { ok: true });
  await vi.waitFor(() => expect(quit).toHaveBeenCalled());
  expect(stop).toHaveBeenCalledWith(serverSpawn.mock.results[0].value, 5000);
});

it("server failure prompts then quits", async () => {
  const original = window;
  let dismiss!: () => void;
  diagnostics.failure.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        dismiss = resolve;
      }),
  );
  const quit = vi.spyOn(app, "quit");
  const child = serverSpawn.mock.results[0].value;
  child.emit("exit", 1);
  expect(diagnostics.failure).toHaveBeenCalledWith(
    "NeoRead 本地服务已停止",
    expect.any(String),
  );
  expect(quit).not.toHaveBeenCalled();
  app.emit("second-instance", {}, []);
  await Promise.resolve();
  expect(window).toBe(original);
  expect(loadURL).toHaveBeenCalledOnce();
  dismiss();
  await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce());
  expect(stop).not.toHaveBeenCalled();
});

it("server exits before readiness: reports only the startup failure", () => {
  expect(diagnostics.failure).toHaveBeenCalledWith(
    "无法打开 NeoRead",
    expect.any(String),
  );
  expect(diagnostics.failure).toHaveBeenCalledOnce();
  expect(stop).not.toHaveBeenCalled();
});

it("normal shutdown does not report a server failure", async () => {
  app.quit();
  ipc.emit("neoread:flushed", event(), 1, { ok: true });
  await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
  serverSpawn.mock.results[0].value.emit("exit", 0);
  expect(diagnostics.failure).not.toHaveBeenCalled();
});

it("keeps the same native window and focuses it without dismissing the loading view during the minimum display interval", async () => {
  expect(exitAnimation).not.toHaveBeenCalled();
  app.emit("second-instance", {}, ["NeoRead.exe"], "/");
  expect(window.focus).toHaveBeenCalledOnce();
  expect(dispose).not.toHaveBeenCalled();
  finishMinimum();
  await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
  expect(window.show).not.toHaveBeenCalled();
});

it("waits for the first application frame without a second show or maximize", async () => {
  expect(loadURL).toHaveBeenCalledOnce();
  const throttle = window.webContents.setBackgroundThrottling;
  expect(throttle.mock.calls).toEqual([[false]]);
  expect(loadURL.mock.invocationCallOrder[0]).toBeLessThan(
    throttle.mock.invocationCallOrder[0],
  );
  expect(throttle.mock.invocationCallOrder[0]).toBeLessThan(
    waitForFrame.mock.invocationCallOrder[0],
  );
  expect(exitAnimation).not.toHaveBeenCalled();
  finishFrame();
  await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
  expect(exitAnimation.mock.invocationCallOrder[0]).toBeLessThan(
    dispose.mock.invocationCallOrder[0],
  );
  expect(throttle.mock.calls).toEqual([[false], [true]]);
  expect(dispose.mock.invocationCallOrder[0]).toBeLessThan(
    throttle.mock.invocationCallOrder[1],
  );
  expect(window.show).not.toHaveBeenCalled();
  expect(window.maximize).not.toHaveBeenCalled();
});

it("allows closing during navigation without requesting a flush from an unloaded page", async () => {
  expect(window.webContents.setBackgroundThrottling).not.toHaveBeenCalled();
  window.close();
  await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
  expect(window.webContents.send).not.toHaveBeenCalled();
  expect(exitAnimation).not.toHaveBeenCalled();
});

it("reports a failed renderer mount and does not fade onto a blank page", () => {
  expect(diagnostics.record).toHaveBeenCalledWith(
    "desktop.start_failed",
    expect.any(Error),
  );
  expect(exitAnimation).not.toHaveBeenCalled();
});

it("removes the loading view even if its animation fails", async () => {
  expect(diagnostics.record).toHaveBeenCalledWith(
    "startup.exit_failed",
    expect.any(Error),
  );
  expect(dispose).toHaveBeenCalledOnce();
  expect(diagnostics.failure).not.toHaveBeenCalled();
});

it.each([true, false])(
  "saves normal bounds and maximized state on close (%s)",
  (maximized) => {
    window.isMaximized.mockReturnValue(maximized);
    window.close();
    expect(savePlacement).toHaveBeenCalledWith({
      bounds: { x: 50, y: 60, width: 1440, height: 940 },
      maximized,
    });
    ipc.emit("neoread:flushed", event(), 1, { ok: true });
  },
);

it("keeps reading shortcuts on the main renderer", () => {
  window.webContents.emit(
    "before-input-event",
    {},
    { type: "keyDown", key: "f", control: true },
  );
  expect(window.webContents.setIgnoreMenuShortcuts).toHaveBeenCalledWith(true);
  window.webContents.emit(
    "before-input-event",
    {},
    { type: "keyUp", key: "f", control: true },
  );
  expect(window.webContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(
    false,
  );
});

it("renders before proxy discovery and delivers the network without waiting on Chromium", async () => {
  vi.resetModules();
  handlers.clear();
  serverSpawn.mockClear();
  loadURL.mockClear();
  exitAnimation.mockClear();
  let finishProxy!: (value: unknown) => void;
  openProxy.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishProxy = resolve;
      }),
  );
  const request = vi.mocked(fetch);
  request.mockClear();
  request.mockImplementation(async (input) =>
    Response.json(
      String(input).includes("/api/settings") ? { appearance: "dark" } : {},
    ),
  );
  await launchDesktop();
  await vi.waitFor(() => expect(exitAnimation).toHaveBeenCalledOnce());
  expect(serverSpawn).toHaveBeenCalledOnce();
  expect(serverSpawn.mock.calls[0][1]).toContain("--desktop-runtime");
  expect(loadURL).toHaveBeenCalledOnce();
  const { nativeTheme } = await import("electron");
  expect(nativeTheme.themeSource).toBe("dark");
  expect(
    startupAppearanceFromHash(new URL(loadURL.mock.calls[0][0]).hash),
  ).toEqual({ appearance: "dark" });
  expect(
    request.mock.calls.some(([url]) =>
      String(url).includes("/api/desktop-runtime/"),
    ),
  ).toBe(false);
  const { session } = await import("electron");
  let applied!: () => void;
  const setProxy = vi
    .spyOn(session.defaultSession, "setProxy")
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          applied = resolve;
        }),
    );
  finishProxy({
    activeEnvironment: { HTTPS_PROXY: "http://127.0.0.1:7890" },
    activeSettings: {},
    stop() {},
  });
  await vi.waitFor(() =>
    expect(
      request.mock.calls.some(([url]) =>
        String(url).endsWith("/desktop-runtime/network"),
      ),
    ).toBe(true),
  );
  expect(setProxy).toHaveBeenCalledOnce();
  applied();
});
it("does not navigate until the theme request completes", async () => {
  vi.resetModules();
  handlers.clear();
  loadURL.mockClear();
  let finish!: (value: Response) => void;
  vi.mocked(fetch).mockImplementation(async (input) =>
    String(input).includes("/api/settings")
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : Response.json({}),
  );
  await launchDesktop();
  await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
  expect(loadURL).not.toHaveBeenCalled();
  finish(Response.json({ appearance: "light" }));
  await vi.waitFor(() => expect(loadURL).toHaveBeenCalledOnce());
  const { nativeTheme } = await import("electron");
  expect(nativeTheme.themeSource).toBe("light");
});

it("reports a theme read failure without showing a fallback-themed window", async () => {
  vi.resetModules();
  handlers.clear();
  loadURL.mockClear();
  diagnostics.failure.mockClear();
  vi.mocked(fetch).mockImplementation(async (input) =>
    String(input).includes("/api/settings")
      ? new Response("unavailable", { status: 503 })
      : Response.json({}),
  );
  await launchDesktop();
  await vi.waitFor(() => expect(diagnostics.failure).toHaveBeenCalledOnce());
  expect(loadURL).not.toHaveBeenCalled();
});

it.each([null, "save failed"])(
  "does not reveal the main window when quitting during the minimum display interval (flush: %s)",
  async (error) => {
    app.quit();
    expect(window.webContents.send).toHaveBeenCalledWith("neoread:flush", 1);
    finishMinimum();
    await vi.waitFor(() => expect(dispose).toHaveBeenCalled());
    expect(window.show).not.toHaveBeenCalled();
    ipc.emit(
      "neoread:flushed",
      event(),
      1,
      error === null ? { ok: true } : { ok: false, error },
    );
    if (error)
      await vi.waitFor(() => expect(window.show).toHaveBeenCalledOnce());
  },
);

it("does not show the real window when quitting while waiting for the first application frame", async () => {
  app.quit();
  finishFrame();
  await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
  expect(exitAnimation).not.toHaveBeenCalled();
  expect(window.show).not.toHaveBeenCalled();
  ipc.emit("neoread:flushed", event(), 1, { ok: true });
});

it("returns to reading after cancelling quit while waiting for the first application frame", async () => {
  app.quit();
  ipc.emit("neoread:flushed", event(), 1, { ok: false, error: "save failed" });
  await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalled());
  finishFrame();
  await vi.waitFor(() => expect(exitAnimation).toHaveBeenCalledOnce());
  expect(diagnostics.failure).not.toHaveBeenCalled();
});

it("acknowledges a discarded note warning and continues closing without a retry choice", async () => {
  const quit = vi.spyOn(app, "quit");
  window.close();
  ipc.emit("neoread:flushed", event(), 1, {
    ok: true,
    noteSaveDiscarded: true,
  });
  await vi.waitFor(() => expect(quit).toHaveBeenCalled());
  expect(showMessageBox).toHaveBeenCalledWith(
    window,
    expect.objectContaining({
      message: "论文笔记保存失败",
      buttons: ["知道了"],
    }),
  );
});

it("delivers each Windows protocol launch once, before or after renderer subscription", () => {
  const id = "a".repeat(32);
  const launch = () =>
    app.emit(
      "second-instance",
      {},
      ["NeoRead.exe", "neoread://open?id=" + id],
      "/",
    );
  launch();
  const take = handlers.get("neoread:take-links")!;
  expect(take(event())).toEqual([{ id }]);
  expect(take(event())).toEqual([]);
  launch();
  expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith(
    "neoread:open-link",
    { id },
  );
  expect(take(event())).toEqual([]);
});
it("rejects foreign frames and origins before invoking desktop actions", () => {
  const restart = handlers.get("neoread:restart")!;
  expect(() =>
    restart({ ...event(), senderFrame: { ...window.webContents.mainFrame } }),
  ).toThrow("Invalid sender");
  window.webContents.mainFrame.url = "https://example.org";
  expect(() => restart(event())).toThrow("Invalid sender");
  expect(window.webContents.send).not.toHaveBeenCalled();
});

it("rejects stale invocations and ignores invalid frame acknowledgements", async () => {
  const choose = handlers.get("neoread:import")!;
  const previous = window.webContents.mainFrame;
  window.webContents.mainFrame = { ...previous };
  const stale = { ...event(), senderFrame: previous };
  for (const invalid of [stale, { ...event(), senderFrame: null }]) {
    expect(() => choose(invalid, "")).toThrow("Invalid sender");
    expect(() => handlers.get("neoread:export-diagnostics")!(invalid)).toThrow(
      "Invalid sender",
    );
    expect(() =>
      handlers.get("neoread:clipboard-write")!(invalid, "secret"),
    ).toThrow("Invalid sender");
    expect(() =>
      ipc.emit("neoread:diagnostic-event", invalid, {}),
    ).not.toThrow();
  }
  const result = move();
  await vi.waitFor(() =>
    expect(window.webContents.send).toHaveBeenCalledWith("neoread:flush", 1),
  );
  ipc.emit("neoread:flushed", stale, 1, { ok: true });
  window.webContents.mainFrame.url = "https://example.org";
  ipc.emit("neoread:flushed", event(), 1, { ok: true });
  expect(ipc.listenerCount("neoread:flushed")).toBe(1);
  window.webContents.mainFrame.url = previous.url;
  ipc.emit("neoread:flushed", event(), 1, { ok: true });
  expect(await result).toBe(true);
});

it("does nothing when the import picker is cancelled", async () => {
  showOpenDialog.mockResolvedValueOnce({
    canceled: true,
    filePaths: ["secret.pdf"],
  });
  vi.mocked(fetch).mockClear();
  await handlers.get("neoread:import")!(event(), "");
  expect(fetch).not.toHaveBeenCalled();
  expect(window.webContents.send).not.toHaveBeenCalledWith(
    "neoread:library-changed",
  );
});

it("refreshes partial imports before rejecting the picker and logs only safe counts and categories", async () => {
  const { readFile } = await import("node:fs/promises");
  vi.mocked(readFile)
    .mockResolvedValueOnce(Buffer.from("pdf"))
    .mockRejectedValueOnce(
      Object.assign(new Error("secret.pdf"), { code: "ENOENT" }),
    );
  showOpenDialog.mockResolvedValueOnce({
    canceled: false,
    filePaths: ["one.pdf", "secret.pdf", "three.pdf"],
  });
  vi.mocked(fetch)
    .mockClear()
    .mockResolvedValueOnce(Response.json({ id: "one" }));
  await expect(
    handlers.get("neoread:import")!(event(), "smart:science"),
  ).rejects.toThrow("无法读取所选 PDF");
  expect(fetch).toHaveBeenCalledOnce();
  const [url, init] = vi.mocked(fetch).mock.calls[0];
  expect(url).toBe("http://127.0.0.1:1234/api/documents");
  expect(init?.headers).toMatchObject({
    Authorization: expect.stringMatching(/^Bearer .+/),
  });
  expect((init?.body as FormData).get("smartCategory")).toBe("science");
  expect(window.webContents.send.mock.calls).toEqual([
    ["neoread:library-changed"],
  ]);
  expect(diagnosticLog).toHaveBeenCalledWith("desktop", {
    level: "error",
    event: "document.import_failed",
    count: 1,
    errorCode: "ENOENT",
  });
});

it("opens the whole system batch in order with one refresh", async () => {
  const { readFile } = await import("node:fs/promises");
  vi.mocked(readFile).mockResolvedValue(Buffer.from("pdf"));
  vi.mocked(fetch)
    .mockResolvedValueOnce(Response.json({ id: "a" }))
    .mockResolvedValueOnce(Response.json({ id: "b" }));
  handlers.get("neoread:take-opened-files")!(event());
  app.emit(
    "second-instance",
    {},
    ["NeoRead.exe", "one.pdf", "two.pdf"],
    "/incoming",
  );
  await vi.waitFor(() =>
    expect(window.webContents.send.mock.calls).toEqual([
      ["neoread:library-changed"],
      ["neoread:open-files", { documents: ["a"] }],
      ["neoread:open-files", { documents: ["b"] }],
    ]),
  );
});

it.each([
  "already hung",
  "hangs during flush",
  "silent renderer",
  "send failed",
])("destroys a stuck window and shuts down once: %s", async (scenario) => {
  vi.useFakeTimers();
  if (scenario === "already hung") window.emit("unresponsive");
  if (scenario === "send failed")
    window.webContents.send.mockImplementationOnce(() => {
      throw new Error("gone");
    });
  expect(window.destroyed).toBe(false);
  const destroy = vi.spyOn(window, "destroy");
  window.close();
  app.quit();
  if (scenario === "hangs during flush") window.emit("unresponsive");
  await vi.advanceTimersByTimeAsync(scenario === "silent renderer" ? 2000 : 0);
  expect(window.destroyed).toBe(true);
  expect(stop).toHaveBeenCalledOnce();
  expect(ipc.listenerCount("neoread:flushed")).toBe(0);
  expect(showMessageBox).not.toHaveBeenCalled();
  ipc.emit("neoread:flushed", event(), 1, { ok: false, error: "late" });
  await vi.runAllTimersAsync();
  expect(destroy).toHaveBeenCalledOnce();
  expect(ipc.listenerCount("neoread:flush-ack")).toBe(0);
  expect(stop).toHaveBeenCalledOnce();
});

it("resumes normal saving after the renderer recovers", async () => {
  window.emit("unresponsive");
  window.emit("responsive");
  app.quit();
  expect(window.webContents.send).toHaveBeenCalledWith("neoread:flush", 1);
  expect(stop).not.toHaveBeenCalled();
  ipc.emit("neoread:flushed", event(), 1, { ok: true });
  await vi.waitFor(() => expect(window.destroyed).toBe(true));
});

it("cancels a pending library move if the renderer hangs", async () => {
  const result = move();
  await vi.waitFor(() =>
    expect(window.webContents.send).toHaveBeenCalledWith("neoread:flush", 1),
  );
  window.emit("unresponsive");
  expect(await result).toBe(false);
  expect(migrate).not.toHaveBeenCalled();
  expect(app.relaunch).not.toHaveBeenCalled();
  expect(stop).toHaveBeenCalledOnce();
});

it("uses the real five second EOF deadline and waits for exit confirmation", async () => {
  const { stopLibraryServer } =
    await vi.importActual<typeof import("./library-location")>(
      "./library-location",
    );
  stop.mockImplementationOnce(stopLibraryServer);
  const child = serverSpawn.mock.results[0].value;
  child.kill.mockReturnValue(true);
  if (process.platform === "win32") {
    const [launcher, args] = serverSpawn.mock.calls[0];
    expect(launcher).toMatch(/neoread-job\.exe$/);
    expect(args[0]).toMatch(/neoread-server\.exe$/);
  }
  vi.useFakeTimers();
  window.close();
  ipc.emit("neoread:flushed", event(), 1, { ok: true });
  await vi.advanceTimersByTimeAsync(4999);
  expect(child.stdin.writableEnded).toBe(true);
  expect(child.kill).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
  expect(child.stdin.listenerCount("error")).toBe(0);
  expect(child.listenerCount("close")).toBe(1); // stderr reader only
  expect(diagnostics.record).not.toHaveBeenCalledWith("desktop.stopping");
  child.emit("exit", null, "SIGKILL");
  child.emit("close", null, "SIGKILL");
  await vi.runAllTimersAsync();
  expect(child.listenerCount("exit")).toBe(0);
  expect(child.listenerCount("close")).toBe(0);
  expect(child.listenerCount("error")).toBe(0);
  expect(diagnostics.record).toHaveBeenCalledWith("desktop.stopping");
  expect(diagnostics.record).not.toHaveBeenCalledWith(
    "server.exit_unconfirmed",
    expect.anything(),
  );
});

it("never sends a kill after exit races a failed graceful stop", async () => {
  const child = serverSpawn.mock.results[0].value;
  stop.mockImplementationOnce(async () => {
    child.emit("exit", 1);
    throw new Error("abnormal exit");
  });
  window.close();
  ipc.emit("neoread:flushed", event(), 1, { ok: true });
  await vi.waitFor(() =>
    expect(diagnostics.record).toHaveBeenCalledWith("desktop.stopping"),
  );
  expect(child.kill).not.toHaveBeenCalled();
});

it.each(["denied", "throws"])(
  "bounds failed termination and still observes a late exit: %s",
  async (failure) => {
    const child = serverSpawn.mock.results[0].value;
    stop.mockRejectedValueOnce(new Error("timeout"));
    child.kill.mockImplementationOnce(() => {
      if (failure === "throws") throw new Error("denied");
      child.emit("error", new Error("denied"));
      return false;
    });
    vi.useFakeTimers();
    window.close();
    ipc.emit("neoread:flushed", event(), 1, { ok: true });
    await vi.advanceTimersByTimeAsync(1500);
    expect(diagnostics.record).toHaveBeenCalledWith(
      "server.terminate_failed",
      expect.any(Error),
    );
    expect(diagnostics.record).toHaveBeenCalledWith(
      "server.exit_unconfirmed",
      expect.any(Error),
    );
    expect(diagnostics.record).toHaveBeenCalledWith("desktop.stopping");
    expect(child.listenerCount("exit")).toBe(1);
    child.emit("exit", 1);
    expect(child.listenerCount("exit")).toBe(0);
  },
);

async function connectPreload() {
  const renderer = Object.assign(new EventEmitter(), {
    send: vi.fn((channel: string, ...args: unknown[]) =>
      ipc.emit(channel, event(), ...args),
    ),
  });
  let bridge!: DesktopBridge;
  vi.stubGlobal("location", { hash: "" });
  vi.doMock("electron", () => ({
    ipcRenderer: renderer,
    contextBridge: {
      exposeInMainWorld: (_name: string, value: DesktopBridge) => {
        bridge = value;
      },
    },
  }));
  await import("../preload/index");
  window.webContents.send.mockImplementation(
    (channel: string, ...args: unknown[]) =>
      renderer.emit(channel, {}, ...args),
  );
  return { bridge, renderer };
}

it("acknowledges before application code and keeps slow saves alive through preload", async () => {
  const { bridge, renderer } = await connectPreload();
  let complete!: () => void;
  const save = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        complete = resolve;
      }),
  );
  bridge.onBeforeClose(save);
  vi.useFakeTimers();
  app.quit();
  expect(renderer.send).toHaveBeenCalledExactlyOnceWith("neoread:flush-ack", 1);
  expect(renderer.send.mock.invocationCallOrder[0]).toBeLessThan(
    save.mock.invocationCallOrder[0],
  );
  await vi.advanceTimersByTimeAsync(30000);
  expect(save).toHaveBeenCalledOnce();
  expect(window.webContents.send).toHaveBeenCalledWith("neoread:flush-ping", 1);
  expect(stop).not.toHaveBeenCalled();
  expect(window.destroyed).toBe(false);
  complete();
  await vi.advanceTimersByTimeAsync(0);
  expect(stop).toHaveBeenCalledOnce();
  expect(renderer.listenerCount("neoread:flush-ping")).toBe(0);
  expect(ipc.listenerCount("neoread:flush-ack")).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("restores the hidden window when saves never settle despite live heartbeats", async () => {
  const { bridge, renderer } = await connectPreload();
  bridge.onBeforeClose(() => new Promise<void>(() => {}));
  vi.useFakeTimers();
  window.show.mockClear();
  window.close();
  expect(window.hide).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(59_999);
  expect(renderer.send).toHaveBeenCalledTimes(60);
  expect(window.show).not.toHaveBeenCalled();
  app.quit();
  await vi.advanceTimersByTimeAsync(1);
  expect(window.show).toHaveBeenCalledOnce();
  expect(diagnosticLog).toHaveBeenCalledWith("desktop", {
    level: "warn",
    event: "reading.flush_timeout",
    durationMs: 60_000,
  });
  expect(showMessageBox).toHaveBeenCalledWith(
    window,
    expect.objectContaining({
      detail: expect.stringContaining("超时"),
      buttons: ["返回阅读", "仍然退出"],
    }),
  );
  expect(stop).not.toHaveBeenCalled();
  expect(renderer.listenerCount("neoread:flush-ping")).toBe(0);
  expect(renderer.listenerCount("neoread:flush-cancel")).toBe(0);
  expect(ipc.listenerCount("neoread:flushed")).toBe(0);
  expect(ipc.listenerCount("neoread:flush-ack")).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  window.focus.mockClear();
  app.emit("second-instance", {}, ["NeoRead.exe"], "/");
  expect(window.focus).toHaveBeenCalledOnce();
});

it("exits once without moving or relaunching when the user discards a timed-out save", async () => {
  const { bridge } = await connectPreload();
  bridge.onBeforeClose(() => new Promise<void>(() => {}));
  vi.useFakeTimers();
  const result = move();
  await vi.advanceTimersByTimeAsync(0);
  showMessageBox.mockResolvedValueOnce({ response: 1 });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await result).toBe(false);
  expect(migrate).not.toHaveBeenCalled();
  expect(app.relaunch).not.toHaveBeenCalled();
  expect(stop).toHaveBeenCalledOnce();
  expect(window.destroyed).toBe(true);
});

it("requires a fresh save after a timed-out library move and ignores late replies", async () => {
  const { bridge, renderer } = await connectPreload();
  const saves: Array<() => void> = [];
  bridge.onBeforeClose(
    () => new Promise<void>((resolve) => saves.push(resolve)),
  );
  vi.useFakeTimers();
  const first = move();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await first).toBe(false);
  expect(migrate).not.toHaveBeenCalled();
  expect(app.relaunch).not.toHaveBeenCalled();
  const retry = move();
  await vi.advanceTimersByTimeAsync(0);
  expect(saves).toHaveLength(2);
  saves[0]();
  ipc.emit("neoread:flushed", event(), 1, { ok: true });
  await vi.advanceTimersByTimeAsync(3000);
  expect(renderer.send).toHaveBeenLastCalledWith("neoread:flush-ack", 2);
  expect(migrate).not.toHaveBeenCalled();
  expect(stop).not.toHaveBeenCalled();
  saves[1]();
  await vi.advanceTimersByTimeAsync(0);
  expect(await retry).toBe(true);
  expect(migrate).toHaveBeenCalledOnce();
  expect(app.relaunch).toHaveBeenCalledOnce();
});

it("rejects empty save errors through preload without migrating", async () => {
  const { bridge, renderer } = await connectPreload();
  bridge.onBeforeClose(() => Promise.reject(""));
  expect(await move()).toBe(false);
  expect(renderer.send).toHaveBeenLastCalledWith("neoread:flushed", 1, {
    ok: false,
    error: "保存失败，请重试。",
  });
  expect(showMessageBox).toHaveBeenCalledWith(
    window,
    expect.objectContaining({ detail: "保存失败，请重试。" }),
  );
  expect(migrate).not.toHaveBeenCalled();
  expect(window.destroyed).toBe(false);
  expect(renderer.listenerCount("neoread:flush-ping")).toBe(0);
});

it("cancels a move when a renderer stops answering after dispatch", async () => {
  const result = move();
  await vi.waitFor(() =>
    expect(window.webContents.send).toHaveBeenCalledWith("neoread:flush", 1),
  );

  vi.useFakeTimers();
  ipc.emit("neoread:flush-ack", event(), 1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(window.webContents.send).toHaveBeenLastCalledWith(
    "neoread:flush-ping",
    1,
  );
  app.quit();
  await vi.advanceTimersByTimeAsync(1999);
  ipc.emit("neoread:flush-ack", { ...event(), senderFrame: {} }, 1);
  ipc.emit("neoread:flush-ack", event(), 0);
  expect(window.destroyed).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await result).toBe(false);
  expect(window.destroyed).toBe(true);
  expect(migrate).not.toHaveBeenCalled();
  expect(ipc.listenerCount("neoread:flush-ack")).toBe(0);
  expect(ipc.listenerCount("neoread:flushed")).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  expect(stop).toHaveBeenCalledOnce();
});

it("shows save failures immediately despite stalled placement and waits for a decision", async () => {
  vi.useFakeTimers();
  savePlacement.mockReturnValueOnce(new Promise(() => {}));
  let dismiss!: () => void;
  showMessageBox.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        dismiss = () => resolve({ response: 0 });
      }),
  );
  window.close();
  ipc.emit("neoread:flush-ack", event(), 1);
  ipc.emit("neoread:flushed", event(), 1, { ok: false, error: "write failed" });
  expect(showMessageBox).toHaveBeenCalledOnce();
  app.quit();
  await vi.advanceTimersByTimeAsync(30000);
  expect(stop).not.toHaveBeenCalled();
  dismiss();
  await vi.advanceTimersByTimeAsync(0);
  expect(window.destroyed).toBe(false);
  expect(window.focus).toHaveBeenCalled();
});
