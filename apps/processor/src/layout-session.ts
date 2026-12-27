import { on } from "node:events";
import { Worker } from "node:worker_threads";
import * as ort from "onnxruntime-node";
import { stage } from "./diagnostics";
import type { Region } from "./layout";
import { resolveModel } from "./model";

// A single caller owns the session. There is at most one outstanding run.
export async function openLayoutSession(model?: string) {
  stage("model_verify");
  const modelPath = await resolveModel(model);
  stage("session_create", 0, ort.env.versions.node ?? "");
  const worker = new Worker(new URL("./inference.mjs", import.meta.url), {
    workerData: { modelPath },
  });
  const exited = new Promise<void>((resolve) =>
    worker.once("exit", () => resolve()),
  );
  const replies = on(worker, "message", { close: ["exit"] });
  const receive = async () => {
    const reply = await replies.next();
    if (reply.done) throw new Error("Inference worker stopped");
    return reply.value[0];
  };
  const provider = await receive();
  if (provider !== "cpu" && provider !== "webgpu") {
    await worker.terminate();
    throw new Error("Invalid inference provider");
  }
  return {
    provider,
    version: ort.env.versions.node,
    detect(
      rgb: Float32Array<ArrayBuffer>,
      panelConfidence: number,
    ): Promise<Region[]> {
      worker.postMessage({ rgb, panelConfidence }, [rgb.buffer]);
      return receive();
    },
    async close() {
      worker.postMessage(null);
      await exited;
    },
  };
}
