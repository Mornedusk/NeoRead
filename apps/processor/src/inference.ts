import { on } from "node:events";
import { parentPort, workerData } from "node:worker_threads";
import * as ort from "onnxruntime-node";
import {
  createInferenceSession,
  intraOpNumThreads,
  preferredExecutionProviders,
} from "./onnx-providers";
import { detectRegions } from "./detect";

// onnxruntime-node defers a synchronous native run to setImmediate. Keep the
// session on this thread so PDFium and PDF.js can actually run alongside it.
const port = parentPort!;
// Verbose WebGPU traces synchronize and log every kernel, even when the
// individual RunOptions request warnings only. Keep detailed tracing opt-in.
const verbose = process.env.NEOREAD_ORT_VERBOSE === "1";
ort.env.logLevel = verbose ? "verbose" : "warning";
const session = await createInferenceSession(workerData.modelPath, {
  intraOpNumThreads,
  interOpNumThreads: 1,
  logSeverityLevel: verbose ? 0 : 2,
  logVerbosityLevel: 1,
});
try {
  port.postMessage(preferredExecutionProviders()[0]);
  for await (const [request] of on(port, "message")) {
    if (!request) break;
    port.postMessage(
      await detectRegions(session, request.rgb, request.panelConfidence),
    );
  }
} finally {
  await session.release();
  port.close();
}
