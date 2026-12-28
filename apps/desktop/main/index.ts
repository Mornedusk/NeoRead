import type { openStartupCache } from "./startup-appearance-cache";
import { app, session } from "electron";
import {
  ProxySettingsService,
  electronProxyConfiguration,
} from "./proxy-settings";
import { startDiagnosticService } from "./diagnostic-service";
import { installLifecycle, type Launch } from "./app-lifecycle";
import { createServerManager } from "./server-manager";
import { createWindowManager } from "./window-manager";
import { registerIpcHandlers } from "./ipc-handlers";
import type { createStartupWindow } from "./startup-window";

interface Startup {
  cache: ReturnType<typeof openStartupCache>;
  startup: ReturnType<typeof createStartupWindow>;
  startedAt: number;
  entryMs: number;
  registerProtocol: boolean;
  queued: Launch[];
}

export interface DesktopRuntime {
  diagnostics: ReturnType<typeof startDiagnosticService>;
  signal: AbortSignal;
  startupStage: (event: string, started?: number) => void;
}

// Bootstrap has already selected the isolated profile, acquired the lock and painted.
export function startDesktop({
  startup,
  cache,
  startedAt,
  entryMs,
  registerProtocol,
  queued,
}: Startup) {
  const controller = new AbortController();
  const diagnostics: DesktopRuntime["diagnostics"] = startDiagnosticService(
    () => windows.main,
    () => server.activeLibrary,
  );
  const runtime: DesktopRuntime = {
    diagnostics,
    signal: controller.signal,
    startupStage(event, started = startedAt) {
      diagnostics.logs.record("desktop", {
        level: "info",
        event,
        durationMs: Math.round(performance.now() - started),
      });
    },
  };
  const { signal, startupStage } = runtime;
  const windows = createWindowManager(runtime, startup, cache);
  const server = createServerManager(runtime);
  let proxySettings: ProxySettingsService | undefined;
  const lifecycle = installLifecycle(runtime, windows, server, () => {
    if (signal.aborted) return;
    controller.abort();
    proxySettings?.stop();
  });
  async function start() {
    diagnostics.logs.record("desktop", {
      level: "info",
      event: "startup.bootstrap_entry",
      durationMs: entryMs,
    });
    startupStage("startup.loading_visible");
    // Windows proxy discovery can take seconds. Neither Go nor the renderer waits for it.
    const proxyStarted = performance.now();
    const proxyReady = ProxySettingsService.open(
      app.getPath("userData"),
      process.env,
    );
    void proxyReady
      .then(async (service) => {
        proxySettings = service;
        if (signal.aborted) {
          service.stop();
          return;
        }
        await session.defaultSession.setProxy(
          electronProxyConfiguration(service.activeSettings),
        );
        startupStage("startup.proxy_ready", proxyStarted);
      })
      .catch((error) => diagnostics.record("startup.proxy_failed", error));
    lifecycle.startLaunches(queued);
    const connection = await server.start(proxyReady, () => {
      void lifecycle.fail(
        "NeoRead 本地服务已停止",
        "已保存的文档和笔记仍保留在本地。可先导出诊断包，再重新打开 NeoRead。",
      );
    });
    if (lifecycle.closing) return;
    const main = await windows.prepareMain(connection, lifecycle);
    if (!main) return;
    registerIpcHandlers({
      window: windows.main,
      importPaths: main.importPaths,
      windows,
      connection,
      server,
      lifecycle,
      diagnostics,
      proxyReady,
    });
    await main.reveal();
    await lifecycle.ready(main.openFiles, registerProtocol);
  }
  void start().catch(async (error) => {
    if (signal.aborted || lifecycle.closing) return;
    diagnostics.record("desktop.start_failed", error);
    await lifecycle.fail(
      "无法打开 NeoRead",
      "可导出启动日志供开发者排查，然后退出重试。",
    );
  });
}
