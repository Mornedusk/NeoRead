import { createCanvas, loadImage } from "@napi-rs/canvas";
import { expect, it, vi } from "vitest";
import { blockPNG } from "./crop";
import type { Box, ReadingRegion } from "./layout";

const block: ReadingRegion = {
  label: "text",
  text: "",
  order: 0,
  confidence: 1,
  bounds: { x: 0.1, y: 0.3, width: 0.4, height: 0.2 },
};

function source(width = 400, height = 400) {
  return {
    original: { width, height },
    canvas: createCanvas(800, 800),
    render: vi.fn(
      (_w: number, _h: number, clip: Box) =>
        new Uint8ClampedArray(clip.width * clip.height * 4),
    ),
  };
}

it("expands to visual math evidence and clips to siblings on the recognition grid", async () => {
  const page = source();
  const ocr = {
    ...block,
    ocr: true as const,
    cropBounds: { x: 0.09, y: 0.28, width: 0.43, height: 0.24 },
  };
  const image = await loadImage(
    blockPNG(page, ocr, [
      { ...block, bounds: { ...block.bounds, y: 0.0852 } },
      ocr,
      { ...block, bounds: { ...block.bounds, y: 0.5128 } },
    ]),
  );
  expect(page.render).toHaveBeenCalledWith(1000, 1000, {
    x: 86,
    y: 286,
    width: 438,
    height: 226,
  });
  expect([image.width, image.height]).toEqual([438, 226]);
});

it.each(["display_formula", "inline_formula", "table"])(
  "renders only the %s window at 180 dpi",
  async (label) => {
    const page = source();
    const image = await loadImage(blockPNG(page, { ...block, label }, []));
    expect(page.render).toHaveBeenCalledWith(1000, 1000, {
      x: 96,
      y: 296,
      width: 408,
      height: 208,
    });
    expect([image.width, image.height]).toEqual([408, 208]);
  },
);

it("keeps panels and crops exceeding the padded pixel budget on the layout canvas", async () => {
  const page = source(401, 401);
  const panel = await loadImage(
    blockPNG(page, { ...block, label: "chart" }, []),
  );
  const table = await loadImage(
    blockPNG(
      page,
      {
        ...block,
        label: "table",
        bounds: { x: 0.002, y: 0.002, width: 0.996, height: 0.996 },
      },
      [],
    ),
  );
  expect(page.render).not.toHaveBeenCalled();
  expect([panel.width, panel.height]).toEqual([326, 166]);
  expect([table.width, table.height]).toEqual([800, 800]);
});

it("caps the virtual page axis even for a tiny crop on an oversized page", () => {
  const page = source(32768, 32768);
  blockPNG(
    page,
    { ...block, ocr: true, bounds: { x: 0, y: 0, width: 0.01, height: 0.01 } },
    [],
  );
  expect(page.render).toHaveBeenCalledWith(16384, 16384, {
    x: 0,
    y: 0,
    width: 165,
    height: 165,
  });
});
