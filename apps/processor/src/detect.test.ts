import { createCanvas } from "@napi-rs/canvas";
import * as ort from "onnxruntime-node";
import { expect, it } from "vitest";
import { detectRegions, layoutInput } from "./detect";
import { digest, model } from "./model";

it("stretches a tall page to planar RGB and requests only the four V4 detection and order outputs", async () => {
  const page = createCanvas(10, 20);
  const context = page.getContext("2d");
  context.fillStyle = "#ff8000";
  context.fillRect(0, 0, 10, 20);
  const session = {
    async run(feeds: Record<string, ort.Tensor>, names: string[]) {
      expect(feeds.image.dims).toEqual([1, 3, 800, 800]);
      expect(feeds.im_shape.data).toEqual(Float32Array.of(800, 800));
      expect(feeds.scale_factor.data).toEqual(Float32Array.of(1, 1));
      expect(names).toEqual([
        "fetch_name_0",
        "fetch_name_2",
        "fetch_name_3",
        "fetch_name_4",
      ]);
      const rgb = feeds.image.data as Float32Array;
      expect(rgb[400 * 800 + 5]).toBe(1);
      expect(rgb[800 * 800 + 400 * 800 + 5]).toBeCloseTo(128 / 255);
      expect(rgb[2 * 800 * 800 + 400 * 800 + 5]).toBe(0);
      return {
        fetch_name_0: new ort.Tensor(
          "float32",
          Float32Array.of(22, 0.8, 80, 160, 720, 160, 720, 640, 80, 640),
          [1, 10],
        ),
        fetch_name_2: new ort.Tensor("int64", BigInt64Array.of(0n), [1, 1]),
        fetch_name_3: new ort.Tensor("float32", Float32Array.of(0), [1, 1, 1]),
        fetch_name_4: new ort.Tensor(
          "float32",
          Float32Array.of(-10000),
          [1, 1, 1],
        ),
      };
    },
  } as unknown as ort.InferenceSession;
  const [region] = await detectRegions(session, layoutInput(page));
  expect(region.label).toBe("text");
  expect(region.bounds.x).toBeCloseTo(0.1);
  expect(region.bounds.height).toBeCloseTo(0.6);
});

// Opt-in: NEOREAD_TEST_LAYOUT_MODEL points at a downloaded copy of the pinned model.
const path = process.env.NEOREAD_TEST_LAYOUT_MODEL;
it.skipIf(!path)(
  "maps detections from the square model input back to the page",
  async () => {
    expect(await digest(path!)).toBe(model.sha256);
    const session = await ort.InferenceSession.create(path!, {
      logSeverityLevel: 3,
    });
    // A tall page catches decoding against page pixels instead of model input.
    const page = createCanvas(1000, 1400),
      c = page.getContext("2d");
    c.fillStyle = "white";
    c.fillRect(0, 0, 1000, 1400);
    c.fillStyle = "black";
    c.font = "bold 30px sans-serif";
    c.fillText("A Synthetic Study of Layout", 220, 110);
    c.font = "17px serif";
    const words =
      "the quick brown fox jumps over a lazy dog while reading layout models detect".split(
        " ",
      );
    for (let y = 180; y < 760; y += 22)
      c.fillText(
        Array.from(
          { length: 9 },
          (_, i) => words[(y + i * 7) % words.length],
        ).join(" "),
        90,
        y,
      );
    c.lineWidth = 3;
    c.strokeRect(150, 800, 700, 420);
    for (let i = 0; i < 8; i++) {
      c.fillStyle = `hsl(${i * 40},70%,50%)`;
      c.fillRect(200 + i * 80, 1180 - (i + 1) * 40, 50, (i + 1) * 40);
    }
    c.fillStyle = "black";
    c.fillText(
      "Figure 1: Bars rendered for a synthetic layout check.",
      260,
      1260,
    );
    const regions = await detectRegions(session, layoutInput(page)).finally(
      () => session.release(),
    );
    const chart = regions.find(
      (r) => r.label === "chart" || r.label === "image",
    );
    expect(chart?.bounds.x).toBeCloseTo(0.15, 1);
    expect(chart?.bounds.y).toBeCloseTo(800 / 1400, 1);
    expect(chart?.bounds.width).toBeCloseTo(0.7, 1);
    expect(chart?.bounds.height).toBeCloseTo(420 / 1400, 1);
    const text = regions.find((r) => r.label === "text");
    const caption = regions.find((r) => r.label === "figure_title");
    expect(text!.order).toBeLessThan(chart!.order);
    expect(chart!.order).toBeLessThan(caption!.order);
  },
  30_000,
);
