import { createCanvas, type Canvas } from "@napi-rs/canvas";
import * as ort from "onnxruntime-node";
import { decodeRegions, defaultPanelConfidence } from "./layout";
import { model } from "./model";

const size = 800;
// Stretch RGB to 800² and request coordinates in that same space.
export function layoutInput(page: Canvas) {
  const input = createCanvas(size, size),
    context = input.getContext("2d");
  context.drawImage(page, 0, 0, size, size);
  const rgba = context.getImageData(0, 0, size, size).data;
  input.width = input.height = 1;
  const area = size * size;
  const rgb = new Float32Array(3 * area);
  for (let i = 0; i < area; i++) {
    rgb[i] = rgba[i * 4] / 255;
    rgb[i + area] = rgba[i * 4 + 1] / 255;
    rgb[i + 2 * area] = rgba[i * 4 + 2] / 255;
  }
  return rgb;
}

export async function detectRegions(
  session: ort.InferenceSession,
  rgb: Float32Array,
  panelConfidence = defaultPanelConfidence,
) {
  const result = await session.run(
    {
      image: new ort.Tensor("float32", rgb, [1, 3, size, size]),
      im_shape: new ort.Tensor(
        "float32",
        new Float32Array([size, size]),
        [1, 2],
      ),
      scale_factor: new ort.Tensor("float32", new Float32Array([1, 1]), [1, 2]),
    },
    Object.values(model.outputs),
  );
  try {
    const { detections, queries, relative, successor } = model.outputs;
    return decodeRegions(
      {
        detections: result[detections].data as Float32Array,
        queries: result[queries].data as BigInt64Array,
        relative: result[relative].data as Float32Array,
        successor: result[successor].data as Float32Array,
      },
      size,
      size,
      panelConfidence,
    );
  } finally {
    for (const tensor of Object.values(result)) tensor.dispose();
  }
}
