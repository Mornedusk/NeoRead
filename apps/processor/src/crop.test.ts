import { createCanvas, loadImage } from "@napi-rs/canvas";
import { expect, it, vi } from "vitest";
import { blockPNG } from "./crop";
import type { Box, ReadingRegion } from "./layout";
import { maxCropPixels } from "./render-page";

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
  expect(page.render).toHaveBeenCalledWith(1600, 1600, {
    x: 138,
    y: 457,
    width: 700,
    height: 363,
  });
  expect([image.width, image.height]).toEqual([700, 363]);
});

it.each(["display_formula", "inline_formula", "table"])(
  "renders only the %s window at 288 dpi",
  async (label) => {
    const page = source();
    const image = await loadImage(blockPNG(page, { ...block, label }, []));
    expect(page.render).toHaveBeenCalledWith(1600, 1600, {
      x: 154,
      y: 474,
      width: 652,
      height: 332,
    });
    expect([image.width, image.height]).toEqual([652, 332]);
  },
);

it("keeps 4x above one megapixel and fits larger padded crops smoothly", async () => {
  const page = source();
  for (const extent of [0.7, 0.75, 0.9, 1]) {
    const inset = (1 - extent) / 2;
    const table = await loadImage(
      blockPNG(
        page,
        {
          ...block,
          label: "table",
          bounds: { x: inset, y: inset, width: extent, height: extent },
        },
        [],
      ),
    );
    const [width, height, clip] = page.render.mock.calls.at(-1)!;
    expect(width).toBe(height);
    // Allow six pixels of padding and one rounded edge on either side.
    const target = Math.min(1600, Math.sqrt(maxCropPixels) / extent);
    expect(width).toBeGreaterThanOrEqual(target - 14 / extent);
    expect(width).toBeLessThanOrEqual(target);
    expect(clip.width * clip.height).toBeLessThanOrEqual(maxCropPixels);
    expect([table.width, table.height]).toEqual([clip.width, clip.height]);
  }
  expect(page.render.mock.calls[0][0]).toBe(1600);
  expect(page.render).toHaveBeenCalledTimes(4);
});

it("reuses the layout canvas for panels and downscales oversized scans within budget", async () => {
  const page = { ...source(800, 800), canvas: createCanvas(1600, 1600) };
  const panel = await loadImage(
    blockPNG(page, { ...block, label: "chart" }, []),
  );
  const scan = await loadImage(
    blockPNG(
      page,
      {
        ...block,
        ocr: true,
        bounds: { x: 0, y: 0, width: 1, height: 1 },
      },
      [],
    ),
  );
  expect(page.render).not.toHaveBeenCalled();
  expect([panel.width, panel.height]).toEqual([646, 326]);
  expect(scan.width).toBe(Math.floor(Math.sqrt(maxCropPixels)));
  expect(scan.width * scan.height).toBeLessThanOrEqual(maxCropPixels);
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
