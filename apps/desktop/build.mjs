import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { readFile, copyFile } from "node:fs/promises";

// Reuse the server module's pinned x/sys Windows bindings.
if (process.platform === "win32") {
  execFileSync(
    "go",
    [
      "build",
      "-trimpath",
      "-ldflags=-s -w",
      "-o",
      "../desktop/bin/neoread-job.exe",
      "../desktop/server-job_windows.go",
    ],
    { cwd: new URL("../server/", import.meta.url), stdio: "inherit" },
  );
}

const asset = async (path, mime) =>
  `data:${mime};base64,${(await readFile(new URL(path, import.meta.url))).toString("base64")}`;
const startupAssets = {
  fontDataURL: await asset(
    "../../assets/fonts/caveat/Caveat-NeoRead-600.ttf",
    "font/ttf",
  ),
  logoLightDataURL: await asset(
    "../../assets/logo/neoread-logo.svg",
    "image/svg+xml",
  ),
  logoDarkDataURL: await asset(
    "../../assets/logo/neoread-logo-dark.svg",
    "image/svg+xml",
  ),
};
let commit = "unknown";
try {
  commit = execFileSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
} catch {}
await build({
  entryPoints: ["main/entry.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: "dist/entry.cjs",
  external: ["electron", "./main.cjs"],
  define: { NEOREAD_STARTUP_ASSETS: JSON.stringify(startupAssets) },
});
await build({
  entryPoints: ["main/index.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: "dist/main.cjs",
  external: ["electron"],
  define: {
    NEOREAD_BUILD_COMMIT: JSON.stringify(commit),
    NEOREAD_STARTUP_ASSETS: JSON.stringify(startupAssets),
  },
});
await build({
  entryPoints: ["preload/index.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: "dist/preload.cjs",
  external: ["electron"],
});

// Included by builder.config.cjs dist/**/* alongside the embedded font.
await copyFile(
  new URL("../../assets/fonts/caveat/OFL.txt", import.meta.url),
  "dist/LICENSE-Caveat.txt",
);
