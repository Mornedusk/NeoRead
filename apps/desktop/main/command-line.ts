import { nativeTarget } from "../native-target";
import { execFile } from "node:child_process";
import { win32 } from "node:path";
import { promisify } from "node:util";
import type { CommandLineStatus } from "@neoread/core/command-line";
const run = promisify(execFile);
function sameDirectory(a: string, b: string) {
  const normal = (path: string) =>
    path.trim().replace(/^"|"$/g, "").replace(/\\+$/, "").toLowerCase();
  return normal(a) === normal(b);
}
/** The user PATH with `directory` added once at the end, keeping the rest verbatim. */
export function pathWith(raw: string, directory: string) {
  const entries = raw.split(";").filter((entry) => entry.trim());
  if (entries.some((entry) => sameDirectory(entry, directory))) return raw;
  return [...entries, directory].join(";");
}
export function pathWithout(raw: string, directory: string) {
  return raw
    .split(";")
    .filter((entry) => entry.trim() && !sameDirectory(entry, directory))
    .join(";");
}

// Reads or writes HKCU\Environment\Path without expanding %VARIABLES%; a write
// also tells running programs (Explorer, new terminals) that it changed. The
// mode is part of the script, never taken from the inherited environment.
function windowsScript(write: boolean) {
  const action = write
    ? String.raw`$key.SetValue('Path', $env:NEOREAD_PATH_VALUE, [Microsoft.Win32.RegistryValueKind]::ExpandString)
    Add-Type -Namespace NeoReadCli -Name Native -MemberDefinition '[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg, UIntPtr wParam, string lParam, uint flags, uint timeout, out UIntPtr result);'
    $result = [UIntPtr]::Zero
    [void][NeoReadCli.Native]::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$result)`
    : String.raw`@{ path = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) } | ConvertTo-Json -Compress`;
  return String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
try {
  ${action}
} finally {
  $key.Close()
}
`;
}

/** The PowerShell environment: inherited NEOREAD_PATH_* variables never reach it. */
export function windowsEnvironment(env: NodeJS.ProcessEnv, write?: string) {
  const clean = Object.fromEntries(
    Object.entries(env).filter(([key]) => !/^NEOREAD_PATH_/i.test(key)),
  );
  return write === undefined ? clean : { ...clean, NEOREAD_PATH_VALUE: write };
}

async function windowsUserPath(
  env: NodeJS.ProcessEnv,
  write?: string,
): Promise<string> {
  const systemRoot =
    Object.entries(env).find(
      ([key]) => key.toLowerCase() === "systemroot",
    )?.[1] || "C:\\Windows";
  const { stdout } = await run(
    win32.join(
      systemRoot,
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    ),
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(windowsScript(write !== undefined), "utf16le").toString(
        "base64",
      ),
    ],
    // A cold PowerShell start can take well over 15 s on slow or scanned machines.
    { env: windowsEnvironment(env, write), windowsHide: true, timeout: 60000 },
  );
  if (write !== undefined) return write;
  const value = JSON.parse(stdout.replace(/^\uFEFF/, "")) as { path?: unknown };
  return typeof value.path === "string" ? value.path : "";
}

export interface CommandLineHost {
  platform?: NodeJS.Platform;
  packaged: boolean;
  /** The bundled `neoread` executable. */
  binary: string;
  env: NodeJS.ProcessEnv;
}

export async function commandLineStatus(
  host: CommandLineHost,
): Promise<CommandLineStatus> {
  if (!host.packaged || !nativeTarget(host.platform).pathInstaller)
    return { supported: false, installed: false, location: host.binary };
  const directory = win32.dirname(host.binary);
  const raw = await windowsUserPath(host.env);
  return {
    supported: true,
    installed: pathWith(raw, directory) === raw,
    location: directory,
  };
}

export async function setCommandLine(
  host: CommandLineHost,
  installed: boolean,
): Promise<CommandLineStatus> {
  if (!host.packaged) throw new Error("开发版不安装命令行工具");
  if (!nativeTarget(host.platform).pathInstaller)
    throw new Error("当前系统不支持安装命令行工具");
  const location = win32.dirname(host.binary);
  const raw = await windowsUserPath(host.env);
  const next = installed ? pathWith(raw, location) : pathWithout(raw, location);
  if (next !== raw) await windowsUserPath(host.env, next);
  return { supported: true, location, installed };
}
