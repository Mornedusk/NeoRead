import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import manifest from "./package.json" with { type: "json" };
import catalog from "../server/internal/neoread/local_models.json" with { type: "json" };
const model = catalog.models.layout;

const root = dirname(fileURLToPath(import.meta.url));
const temporary = await mkdtemp(join(tmpdir(), "neoread-model-build-"));
try {
  const prepare = join(temporary, "prepare-model.mjs");
  await build({
    absWorkingDir: root,
    entryPoints: ["src/prepare-model-cli.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: prepare,
  });
  const result = spawnSync(process.execPath, [prepare, join(root, "models")], {
    stdio: "inherit",
    env: { ...process.env, NODE_USE_ENV_PROXY: "1" },
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error("Failed to prepare the layout model");
} finally {
  await rm(temporary, { recursive: true, force: true });
}
const pdfium = spawnSync(process.execPath, [join(root, "prepare-pdfium.mjs")], {
  stdio: "inherit",
  env: { ...process.env, NODE_USE_ENV_PROXY: "1" },
});
if (pdfium.error) throw pdfium.error;
if (pdfium.status !== 0) throw new Error("Failed to prepare PDFium");

await rm(join(root, "dist"), { recursive: true, force: true });
await build({
  absWorkingDir: root,
  entryPoints: [
    "src/main.ts",
    "src/inference.ts",
    "src/repair-text.ts",
    "src/model.ts",
    "src/corpus.ts",
    "src/paper-metadata.ts",
    "src/render-pages.ts",
  ],
  bundle: true,
  platform: "node",
  format: "esm",
  // Only production dependencies ship with the worker. Bundle workspace TS.
  external: Object.keys(manifest.dependencies),
  // Keep the worker lazy so native module errors reach main.ts diagnostics.
  splitting: true,
  outdir: join(root, "dist"),
  outExtension: { ".js": ".mjs" },
});
const models = join(root, "dist/models");
await rm(models, { recursive: true, force: true });
await mkdir(models, { recursive: true });
const filename = `${model.name}-${model.revision}.onnx`;
await cp(join(root, "models", filename), join(models, filename));
await cp(join(root, "model-license"), models, { recursive: true });
// The library sits beside the worker chunks, with the licences it ships under.
await cp(
  join(root, "pdfium", `${process.platform}-${process.arch}`),
  join(root, "dist/pdfium"),
  { recursive: true },
);
