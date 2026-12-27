import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveModel } from "./model";

vi.mock("../../server/internal/neoread/local_models.json", async () => {
  const { createHash } = await import("node:crypto");
  return {
    default: {
      models: {
        layout: {
          files: [
            {
              name: "fixture",
              revision: "pinned",
              bytes: 7,
              sha256: createHash("sha256").update("current").digest("hex"),
            },
          ],
        },
      },
    },
  };
});

it("ships attribution for the exact pinned V4 weights", async () => {
  const { default: catalog } = await vi.importActual<{
    default: typeof import("../../server/internal/neoread/local_models.json");
  }>("../../server/internal/neoread/local_models.json");
  const spec = { ...catalog.models.layout, ...catalog.models.layout.files[0] };
  const notice = await readFile(
    new URL("../model-license/NOTICE.md", import.meta.url),
    "utf8",
  );
  expect(spec.name).toBe("PP-DocLayoutV4");
  for (const value of [
    spec.repository,
    spec.revision,
    spec.file,
    spec.sha256,
    spec.bytes.toLocaleString("en-US"),
  ])
    expect(notice).toContain(value);
});

const roots: string[] = [];
async function temporary() {
  const root = await mkdtemp(join(tmpdir(), "neoread-model-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

it("uses a verified local model without downloading or writing to the library", async () => {
  const root = await temporary();
  const path = join(root, "layout.onnx");
  await writeFile(path, "current");
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  vi.stubEnv("NEOREAD_LAYOUT_MODEL", path);
  await expect(resolveModel()).resolves.toBe(path);
  expect(fetch).not.toHaveBeenCalled();
  expect(await readdir(root)).toEqual(["layout.onnx"]);
});

it.each(["short", "changed", "current-extra"])(
  "rejects %s model contents without replacing the file or downloading",
  async (contents) => {
    const root = await temporary();
    const path = join(root, "layout.onnx");
    await writeFile(path, contents);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(resolveModel(path)).rejects.toThrow("版面模型校验失败");
    expect(fetch).not.toHaveBeenCalled();
    expect(await readFile(path, "utf8")).toBe(contents);
  },
);

it("fails locally when the model is missing", async () => {
  const root = await temporary();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await expect(resolveModel(join(root, "missing.onnx"))).rejects.toThrow(
    "未找到版面模型",
  );
  expect(fetch).not.toHaveBeenCalled();
  expect(await readdir(root)).toEqual([]);
});
