import { buildTarget } from "./build-target.mjs";
import { checkSource } from "./release-source.mjs";
import { spawnSync } from "node:child_process";
import { cp, mkdir, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { paddleDir, preparePaddleVL } from "./prepare-paddle-vl.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const desktop = join(root, "apps/desktop");
const staging = join(desktop, "staging");
const processor = join(staging, "processor");
const target = buildTarget("package");
checkSource();
const pnpm = process.env.npm_execpath;
if (!pnpm) throw new Error("Run with pnpm package or pnpm package:dir.");
function run(command, args, cwd = root) {
  const result = spawnSync(command, args, {
    cwd,
    stdio: "inherit",
    env: process.env,
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`${command} failed (${result.status ?? result.signal})`);
}
run(process.execPath, [pnpm, "build"]);
await rm(staging, { recursive: true, force: true });
await mkdir(staging, { recursive: true });
const files = await preparePaddleVL();
const paddle = join(staging, "paddle-vl");
await mkdir(paddle);
for (const file of files) await cp(join(paddleDir, file), join(paddle, file));
run(process.execPath, [
  pnpm,
  "--filter",
  "@neoread/processor",
  "deploy",
  "--prod",
  "--config.inject-workspace-packages=true",
  "--config.node-linker=hoisted",
  processor,
]);
// Include lazy worker/shared chunks as well as entrypoints and the model.
await cp(join(processor, "dist"), processor, { recursive: true });
await rm(join(processor, "dist"), { recursive: true });
await cp(
  join(root, "scripts/processor-smoke.mjs"),
  join(processor, "smoke.mjs"),
);
await cp(join(root, "apps/web/dist"), join(staging, "web"), {
  recursive: true,
});
await mkdir(join(staging, "bin"));
for (const binary of [target.server, target.cli]) {
  await cp(join(desktop, "bin", binary), join(staging, "bin", binary));
}
// onnxruntime-node ships other platforms too. Keep the native runner's ABI only.
const nativeRoot = join(processor, "node_modules/onnxruntime-node/bin/napi-v6");
for (const platform of await readdir(nativeRoot)) {
  if (platform !== target.platform)
    await rm(join(nativeRoot, platform), { recursive: true });
  else
    for (const arch of await readdir(join(nativeRoot, platform))) {
      if (arch !== target.arch)
        await rm(join(nativeRoot, platform, arch), { recursive: true });
    }
}
run(
  process.execPath,
  [
    pnpm,
    "exec",
    "electron-builder",
    "--config",
    "builder.config.cjs",
    "--publish",
    "never",
    "--x64",
    "--win",
    process.argv.includes("--dir") ? "dir" : "nsis",
  ],
  desktop,
);
run(process.execPath, [join(root, "scripts/package-smoke.mjs")]);
