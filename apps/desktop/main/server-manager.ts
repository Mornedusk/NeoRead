import { nativeTarget } from "../native-target";
import { app } from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { startLibraryRecoveryServer } from "./library-recovery-server";
import { randomBytes } from "node:crypto";
import { serverSpawnDiagnostics } from "./server-spawn-diagnostics";
import {
  libraryDirectory,
  migrateLibrary,
  saveLibraryDirectory,
  stopLibraryServer,
  validateLibraryDirectory,
} from "./library-location";
import type { DesktopRuntime } from "./index";
import type { ProxySettingsService } from "./proxy-settings";

export type ServerManager = ReturnType<typeof createServerManager>;
export type Connection = Awaited<ReturnType<ServerManager["start"]>>;
export interface LibraryMove {
  destination: string;
  existing: boolean;
}

// The first stdout line must identify the listener launched with our own secret.
// Only forward progress during library migration may extend the ready deadline.
export function startupWatchdog(timeout: () => void) {
  const deadline = Date.now() + 15 * 60_000;
  let progress = 0,
    closed = false;
  function expire() {
    closed = true;
    timeout();
  }
  let timer = setTimeout(expire, 20_000);
  return {
    advance(line: string) {
      const match = /^NEOREAD_BLOCK_MIGRATION ([1-9][0-9]*)$/.exec(line);
      if (!match || closed) return false;
      const next = Number(match[1]);
      if (Number.isSafeInteger(next) && next > progress) {
        progress = next;
        clearTimeout(timer);
        timer = setTimeout(expire, Math.min(20_000, deadline - Date.now()));
      }
      return true;
    },
    stop() {
      closed = true;
      clearTimeout(timer);
    },
  };
}

export function readyOrigin(line: string, token: string) {
  const ready = JSON.parse(line);
  const endpoint = new URL(ready.url);
  if (
    endpoint.protocol !== "http:" ||
    endpoint.hostname !== "127.0.0.1" ||
    !endpoint.port ||
    endpoint.port === "0" ||
    endpoint.origin !== ready.url ||
    ready.token !== token
  )
    throw new Error("Invalid local endpoint");
  return endpoint.origin;
}

export function createServerManager({
  diagnostics,
  signal,
  startupStage,
}: DesktopRuntime) {
  let child: ChildProcess | undefined;
  let serverStop: Promise<void> | undefined;
  let activeLibrary: string | undefined;
  let recoveryServer:
    Awaited<ReturnType<typeof startLibraryRecoveryServer>> | undefined;
  const root = resolve(__dirname, "../..");
  const bin = app.isPackaged
    ? join(process.resourcesPath, "bin")
    : join(root, "desktop", "bin");
  const target = nativeTarget();
  const binary = join(bin, target.server);
  const web = app.isPackaged
    ? join(process.resourcesPath, "web")
    : join(root, "web", "dist");
  async function start(
    proxyReady: Promise<ProxySettingsService>,
    onExit: () => void,
  ) {
    let libraryWarning = "";
    try {
      activeLibrary = await libraryDirectory(app.getPath("userData"));
    } catch (error) {
      libraryWarning = (error as Error).message;
      diagnostics.logs.record("desktop", {
        level: "warn",
        event: "library.unavailable",
        detail: libraryWarning,
      });
      signal.throwIfAborted();
      recoveryServer = await startLibraryRecoveryServer(web);
      if (signal.aborted) recoveryServer.stop();
    }
    signal.throwIfAborted();
    const token = activeLibrary ? randomBytes(32).toString("hex") : "";
    const url = recoveryServer
      ? recoveryServer.url
      : await startServer(activeLibrary!, token, onExit);
    signal.throwIfAborted();
    startupStage("startup.server_ready");
    if (!recoveryServer)
      void proxyReady
        .then(async (service) => {
          if (signal.aborted) return;
          const value = Object.fromEntries(
            [
              "HTTP_PROXY",
              "HTTPS_PROXY",
              "ALL_PROXY",
              "NO_PROXY",
              "http_proxy",
              "https_proxy",
              "all_proxy",
              "no_proxy",
            ].map((key) => [key, service.activeEnvironment[key] ?? null]),
          );
          const response = await fetch(`${url}/api/desktop-runtime/network`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(value),
            signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
          });
          if (!response.ok) throw new Error("无法传递启动环境");
        })
        .catch((error) => {
          if (!signal.aborted)
            diagnostics.record("startup.network_delivery_failed", error);
        });
    return { url, token, libraryWarning, activeLibrary };
  }

  function startServer(
    library: string,
    serverToken: string,
    onExit: () => void,
  ) {
    const childEnv = process.env;
    diagnostics.logs.secrets.push(serverToken);
    diagnostics.record("server.start_requested");
    // On Windows the launcher joins a kill-on-close Job before starting Go.
    // Its original process handle is our only force-stop authority.
    const launcher =
      process.platform === "win32" ? join(bin, "neoread-job.exe") : binary;
    const server = spawn(
      launcher,
      [
        ...(launcher === binary ? [] : [binary]),
        "--port",
        "0",
        "--logs",
        diagnostics.directory,
        "--session",
        diagnostics.logs.sessionId,
        "--data",
        library,
        "--shutdown-on-stdin",
        "--desktop-runtime",
        "--web",
        web,
      ],
      {
        windowsHide: true,
        env: {
          ...childEnv,
          NEOREAD_TOKEN: serverToken,
          NEOREAD_ENGINE_DIR: join(app.getPath("userData"), "local-engine"),
          NEOREAD_HARNESS_DIR: join(
            app.getPath("userData"),
            "harness-bindings",
          ),
          NEOREAD_NODE: process.execPath,
          NEOREAD_PADDLE_VL: !target.paddle
            ? undefined
            : app.isPackaged
              ? join(process.resourcesPath, "paddle-vl")
              : resolve(
                  childEnv.NEOREAD_PADDLE_VL_DIR ||
                    join(root, "../.cache/paddle-vl"),
                ),
          NEOREAD_PROCESSOR: app.isPackaged
            ? join(process.resourcesPath, "processor", "main.mjs")
            : join(root, "processor", "dist", "main.mjs"),
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    child = server;
    return new Promise<string>((accept, reject) => {
      let started = false;
      const watchdog = startupWatchdog(() => {
        void terminate(server);
        reject(new Error("本地服务启动超时"));
      });
      const stderrLines = createInterface({ input: server.stderr });
      stderrLines.on("line", (line) => {
        if (watchdog.advance(line)) return;
        diagnostics.logs.record("server-stderr", {
          level: "error",
          event: "server.stderr",
          detail: line.slice(0, 16000),
        });
      });
      const processError = (err: Error) => {
        // A failed kill also emits error. Only a failed spawn has no PID.
        if (server.pid !== undefined) {
          diagnostics.record("server.process_error", err);
          return;
        }
        child = undefined;
        diagnostics.logs.record("desktop", {
          level: "error",
          event: "server.spawn_failed",
          ...serverSpawnDiagnostics(launcher, err),
        });
        watchdog.stop();
        reject(err);
      };
      server.on("error", processError);
      server.once("close", () => {
        server.removeListener("error", processError);
        stderrLines.close();
      });
      server.once("exit", (code) => {
        child = undefined;
        diagnostics.logs.record("desktop", {
          level: signal.aborted ? "info" : "error",
          event: "server.exited",
          exitCode: code,
        });
        watchdog.stop();
        reject(new Error(`本地服务已退出 (${code})`));
        if (started && !signal.aborted) onExit();
      });
      const lines = createInterface({ input: server.stdout });
      lines.once("line", (line) => {
        try {
          const origin = readyOrigin(line, serverToken);
          started = true;
          diagnostics.record("server.ready");
          watchdog.stop();

          accept(origin);
        } catch {
          watchdog.stop();
          reject(new Error("本地服务返回了无效启动信息"));
        } finally {
          lines.close();
        }
      });
    });
  }
  function stopBackend(timeoutMs?: number) {
    const server = child;
    if (!server) return Promise.resolve();
    // A rejected stop during a library move falls through to quit's force-stop
    // path, rather than spending the shutdown timeout a second time.
    return (serverStop ??= stopLibraryServer(server, timeoutMs).then(() => {
      if (child === server) child = undefined;
    }));
  }
  async function changeLibrary(move: LibraryMove) {
    if (move.existing) {
      await stopBackend();
      await validateLibraryDirectory(move.destination, binary);
      await saveLibraryDirectory(app.getPath("userData"), move.destination);
    } else
      await migrateLibrary(
        app.getPath("userData"),
        activeLibrary!,
        move.destination,
        binary,
        stopBackend,
      );
  }
  async function terminate(server: ChildProcess) {
    if (child !== server) return;
    // kill() only reports that termination was requested. Keep ownership
    // until exit, even on denial or a missed confirmation deadline.
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        server.removeListener("exit", done);
        resolve();
      };
      const timer = setTimeout(() => {
        diagnostics.record(
          "server.exit_unconfirmed",
          new Error("Exit timeout"),
        );
        done();
      }, 1500);
      server.once("exit", done);
      try {
        if (!server.kill("SIGKILL") && child === server)
          diagnostics.record(
            "server.terminate_failed",
            new Error("Kill rejected"),
          );
      } catch (error) {
        diagnostics.record("server.terminate_failed", error);
      }
    });
  }
  function shutdown() {
    recoveryServer?.stop();
    if (!child) return;
    const server = child;
    // Stdin EOF lets Go drain Work sessions before the forced fallback.
    return stopBackend(5000).catch((error) => {
      diagnostics.record("server.stop_failed", error);
      return terminate(server);
    });
  }
  return {
    start,
    changeLibrary,
    shutdown,
    binary,
    bin,
    get activeLibrary() {
      return activeLibrary;
    },
  };
}
