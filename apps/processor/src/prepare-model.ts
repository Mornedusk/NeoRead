import { download, modelURL } from "./model-download";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { model, verifyModel } from "./model";

// Build-time only: the runtime worker never imports this module.
export async function prepareModel(
  directory: string,
  source?: string,
  expected = model,
) {
  await mkdir(directory, { recursive: true });
  const target = join(directory, `${expected.name}-${expected.revision}.onnx`);
  try {
    await verifyModel(target, expected);
    return target;
  } catch (error) {
    // A bad cache is an error, not a reason to silently overwrite it.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const part = `${target}.${randomUUID()}.part`;
  try {
    if (source) {
      await verifyModel(source, expected);
      await copyFile(source, part);
    } else {
      console.log(`Preparing ${expected.name} (${expected.bytes} bytes)`);
      await download(modelURL(expected, expected.file), part, expected.bytes);
    }
    await verifyModel(part, expected);
    await rename(part, target);
    return target;
  } finally {
    await rm(part, { force: true });
  }
}
