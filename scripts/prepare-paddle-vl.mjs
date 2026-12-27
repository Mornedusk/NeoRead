import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { resolve, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

export const paddleDir = resolve(
  process.env.NEOREAD_PADDLE_VL_DIR ||
    fileURLToPath(new URL("../.cache/paddle-vl", import.meta.url)),
);
const model = "PaddleOCR-VL-1.8-GGUF";
const source = `https://huggingface.co/PaddlePaddle/${model}/resolve/160d75aebaf1c56c6bd3b8b195e14d2a2b9b52a2`;

async function verified(name, url, size, digest) {
  const path = join(paddleDir, name);
  async function valid(file) {
    if ((await stat(file, { throwIfNoEntry: false }))?.size !== size)
      return false;
    const hash = createHash("sha256");
    await pipeline(createReadStream(file), hash);
    return hash.digest("hex") === digest;
  }
  if (!(await valid(path))) {
    console.log("Downloading", name);
    const temp = path + "." + process.pid + ".part";
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
      await pipeline(response.body, createWriteStream(temp));
      if (!(await valid(temp)))
        throw new Error(`${name}: size or SHA-256 mismatch`);
      await rename(temp, path);
    } finally {
      await rm(temp, { force: true });
    }
  }
  console.log("Verified", name, digest);
  return path;
}

// Hash the extracted b13731 set too, so a staged, archive-free directory
// can be reused offline without overwriting an in-use Windows executable.
async function runtimeFiles() {
  const files = (await readdir(paddleDir))
    .filter((name) =>
      /^(?:llama-server\.exe|(?:ggml[\w-]*|llama-server-impl|llama-common|llama|mtmd|libomp)\.dll|LICENSE-LLVM-OpenMP)$/.test(
        name,
      ),
    )
    .sort();
  const hash = createHash("sha256");
  for (const name of files)
    hash.update(name).update(await readFile(join(paddleDir, name)));
  return hash.digest("hex") ===
    "64e077f5da157cc54f3bda43f9ebb9ccb5ec59eec9d109fd58d7398ea7ce4c1a"
    ? files
    : null;
}

async function runtime() {
  const cached = await runtimeFiles();
  if (cached) return cached;
  const archive = await verified(
    "runtime.zip",
    "https://github.com/ggml-org/llama.cpp/releases/download/b13731/llama-b13731-bin-win-vulkan-x64.zip",
    31194984,
    "6491e2f8e19dd9f1f6acf2c5944e01a6ff76cb9330ce0b915489d0b8aba68d19",
  );
  const files = [
    "llama-server.exe",
    "llama-server-impl.dll",
    "llama-common.dll",
    "llama.dll",
    "mtmd.dll",
    "libomp.dll",
    "ggml*.dll",
    "LICENSE-LLVM-OpenMP",
  ];
  execFileSync("tar", ["-xf", archive, "-C", paddleDir, ...files], {
    windowsHide: true,
  });
  const extracted = await runtimeFiles();
  if (!extracted)
    throw new Error("Unexpected llama-server Vulkan files in " + paddleDir);
  return extracted;
}

export async function preparePaddleVL() {
  await mkdir(paddleDir, { recursive: true });
  const files = await runtime();
  console.log("Verified llama-server Vulkan b13731");
  await Promise.all([
    verified(
      model + ".gguf",
      source + "/" + model + ".gguf",
      935768736,
      "01583c92c074f87c87b6b79f40097848fdc79c752eb312dd77dfed4af61414ac",
    ),
    verified(
      model + "-mmproj.gguf",
      source + "/" + model + "-mmproj.gguf",
      881770560,
      "7562bdda11508e21e988791409a01b2e65a7e7dd97d8ecd5baec475ec76ab567",
    ),
  ]);
  return [...files, model + ".gguf", model + "-mmproj.gguf"];
}

if (resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await preparePaddleVL();
