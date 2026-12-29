import { createCanvas, loadImage } from "@napi-rs/canvas";
import { cropPNG } from "./crop";
import { expect, it } from "vitest";
import { labels, readingRegions, type TextSpan } from "./layout";
import { hasVisualMath } from "./visual-math-gate";

function span(
  text: string,
  x = 0,
  baseline = 10,
  em = 10,
  width = 10,
): TextSpan {
  return {
    text,
    baseline,
    em,
    bounds: { x, y: baseline - 0.8 * em, width, height: em },
  };
}

it.each([
  [span("x", 10, 6, 7), span("3", 10, 14, 7)],
  [span("∂", 10, 6, 7), span("∂x", 10, 14, 7)],
  [span("5", 10, 4), span("12", 10, 16)],
  [span("∑", 10), span("n", 10, 5, 6), span("i=1", 10, 15, 6)],
  ...["→", "~", "^", "¯"].map((mark) => [span("x", 10), span(mark, 10, 6)]),
  [span("{", 10, 10, 14)],
  [span("√", 10, 10, 14)],
  ...["⎣", "\ue001", "\u{f0000}", "\ufffd", "a\u0001b"].map((mark) => [
    span(mark, 10),
  ]),
  ...["R", "5x", "p"].map((base) => [
    span(base, 10),
    span("2", 20, 6, 7),
    span("y", 26),
  ]),
  [span("v", 10), span("p", 20, 12, 7), span("1", 30, 14, 5)],
  [span("D", 10), span("v", 20, 12, 7), span("1", 30, 14, 5), span("f", 40)],
  [span("=", 10), span("word", 20), span("2", 30, 6, 7)],
  [span("word", 10), span("2", 20, 6, 7), span("+", 30)],
])("routes two-dimensional or unmapped type %#", (...items) => {
  expect(hasVisualMath([span("Let"), ...items])).toBe(true);
});

it.each([
  [span("普通中文段落"), span("第二行", 0, 22)],
  [
    span("previous", 0, 10, 10, 40),
    span("results", 0, 22),
    span("1", 10, 18, 7),
  ],
  [span("plain text"), span("another line", 0, 20)],
  [span("results¹ GPU⁵ [1, 2]")],
  ...["Vaswani", "Noam", "results", "GPU", "End."].flatMap((base) =>
    ["*", "∗ †", "‡", "5", "1–3", "[1, 2]"].map((mark) => [
      span(base),
      span(mark, 10, 6, 7),
    ]),
  ),
  [
    span("same"),
    { ...span("baseline", 10), bounds: { x: 10, y: 0, width: 10, height: 7 } },
  ],
])("keeps prose and citations native %#", (...items) => {
  expect(hasVisualMath(items)).toBe(false);
});

it("requires thirty percent overlap of the narrower span", () => {
  expect(hasVisualMath([span("x"), span("y", 7, 6)])).toBe(true);
  expect(hasVisualMath([span("x"), span("y", 7.1, 6)])).toBe(false);
});
const region = {
  label: "text",
  order: 0,
  confidence: 1,
  bounds: { x: 0, y: 2, width: 40, height: 10 },
};

it.each(labels)(
  "routes visual evidence only in readable math text (%s)",
  (label) => {
    const eligible = [
      "text",
      "vertical_text",
      "abstract",
      "paragraph_title",
      "doc_title",
      "figure_title",
      "footnote",
      "vision_footnote",
      "aside_text",
    ].includes(label);
    const owner = { ...region, label };
    const inline = { ...region, label: "inline_formula" as const };
    const routes = (items: TextSpan[], detections = [owner]) =>
      readingRegions(detections, items)
        .blocks.filter((b) => b.ocr)
        .map((b) => b.label);
    const expected = eligible ? [label] : [];
    expect(routes([span("n"), span("e", 10, 13, 7)])).toEqual(expected);
    expect(routes([span("Body")], [owner, inline])).toEqual(expected);
    for (const glyph of ["⎛", "\u0002"])
      expect(routes([span("Body"), span(glyph, 10)])).toEqual(expected);
    for (const mark of ["*", "†", "1"])
      expect(routes([span("FIG. 1. Results"), span(mark, 10, 6, 7)])).toEqual(
        [],
      );
    expect(routes([span("FIG. 1. Plain caption.")])).toEqual([]);
  },
);

it("preserves caption glyphs between panels without taking pixels from either side", async () => {
  const canvas = createCanvas(100, 100);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "red";
  ctx.fillRect(0, 0, 100, 100);
  ctx.fillStyle = "blue";
  ctx.fillRect(30, 20, 40, 80);
  const caption = {
    ...region,
    label: "figure_title",
    bounds: { x: 0.31, y: 0.21, width: 0.38, height: 0.2 },
  };
  const panels = [
    { x: 0, y: 0, width: 0.3, height: 1 },
    { x: 0.7, y: 0, width: 0.3, height: 1 },
    { x: 0.3, y: 0, width: 0.4, height: 0.2 },
  ].map((bounds) => ({ ...region, label: "chart", bounds }));
  const { blocks } = readingRegions(
    [caption, ...panels],
    [
      { text: "FIG. 9. Profile", bounds: caption.bounds },
      { text: "⎛", bounds: { x: 0.28, y: 0.18, width: 0.44, height: 0.2 } },
    ],
  );
  const block = blocks.find((b) => b.label === "figure_title")!;
  expect(block.cropBounds?.x).toBeCloseTo(0.3);
  expect(block.cropBounds?.width).toBeCloseTo(0.4);
  expect(block.cropBounds?.y).toBeCloseTo(0.2);
  const image = await loadImage(
    cropPNG(canvas, block.cropBounds!, {
      anchor: block.bounds,
      siblings: blocks,
    }),
  );
  expect(image.width).toBe(40);
  const pixels = createCanvas(image.width, image.height).getContext("2d");
  pixels.drawImage(image, 0, 0);
  const data = pixels.getImageData(0, 0, image.width, image.height).data;
  expect(
    data.every((value, i) => (i % 4 < 2 ? value === 0 : value === 255)),
  ).toBe(true);
});

it.each([
  {
    name: "quantity and unit",
    spans: [span("The volume is 3 cm"), span("3", 10, 6, 7)],
    ocr: true,
  },
  {
    name: "separate unit",
    spans: [span("3"), span("cm", 15), span("³", 25, 6, 7)],
    ocr: true,
  },
  { name: "square metre", spans: [span("m"), span("2", 10, 6, 7)], ocr: true },
  {
    name: "inverse second",
    spans: [span("s"), span("−1", 10, 6, 7)],
    ocr: true,
  },
  {
    name: "equal size exponent",
    spans: [span("x"), span("2", 10, 6)],
    ocr: true,
  },
  { name: "frequency", spans: [span("f"), span("RMF", 10, 13, 7)], ocr: true },
  {
    name: "accent and subscript",
    spans: [span("b"), span("~", 0, 6), span("⊥", 10, 13, 7)],
    ocr: true,
  },
  {
    name: "fraction after a space",
    spans: [span("We use"), span("1", 15, 6, 7), span("2", 15, 14, 7)],
    ocr: true,
  },
  {
    name: "full size fraction before prose",
    spans: [span("1", 0, 5), span("2", 0, 15), span("is half", 15)],
    ocr: true,
  },
  {
    name: "fraction at the edge of the smaller em",
    spans: [span("Take"), span("1", 15, 5, 5), span("2", 15, 15, 5)],
    ocr: true,
  },
  {
    name: "comma citation",
    spans: [span("probe,"), span("13", 10, 6, 7)],
    ocr: false,
  },
  {
    name: "citation before an English article",
    spans: [span("probe,"), span("13", 10, 6, 7), span("a tool", 22)],
    ocr: false,
  },
  {
    name: "period citation",
    spans: [span("analysis."), span("¹³", 10, 6, 7)],
    ocr: false,
  },
  {
    name: "citation list",
    spans: [span("results,"), span("²⁷,²⁸", 10, 6, 7)],
    ocr: false,
  },
  {
    name: "quantity followed by prose",
    spans: [span("3 men"), span("13", 10, 6, 7)],
    ocr: false,
  },
  {
    name: "bracketed reference following a unit",
    spans: [span("3 cm"), span("[13]", 10, 6, 7)],
    ocr: false,
  },
  {
    name: "adjacent prose",
    spans: [span("We use a probe."), span("The probe works.", 0, 20)],
    ocr: false,
  },
  {
    name: "separate columns",
    spans: [span("We use"), span("1", 15, 6, 7), span("2", 27, 14, 7)],
    ocr: false,
  },
])(
  "routes $name from local geometry without inline detections",
  ({ spans, ocr }) => {
    const bounds = { x: 0, y: -5, width: 50, height: 35 };
    for (const items of [spans, [...spans].reverse()]) {
      const { blocks } = readingRegions([{ ...region, bounds }], items);
      expect(blocks).toHaveLength(1);
      expect(!!blocks[0].ocr).toBe(ocr);
    }
  },
);

it("uses contained inline detections without changing text ownership or anchors", () => {
  const inline = {
    ...region,
    label: "inline_formula",
    bounds: { x: 10, y: 0, width: 10, height: 14 },
  };
  const native = [span("Body")];
  const { blocks } = readingRegions([region, inline], native);
  expect(blocks).toEqual([
    {
      ...region,
      text: "Body",
      ocr: true,
      cropBounds: { x: 0, y: 0, width: 40, height: 14 },
    },
  ]);
  for (const other of [
    { ...inline, confidence: 0.1 },
    { ...inline, bounds: { ...inline.bounds, x: 39 } },
  ])
    expect(
      readingRegions([region, other], native).blocks[0].ocr,
    ).toBeUndefined();
});
it("retains visual evidence removed from reading text", () => {
  for (const glyph of ["⎛", "\u0002"]) {
    const { blocks } = readingRegions(
      [region],
      [span("Body"), span(glyph, 10, 10, 20)],
    );
    expect(blocks[0]).toMatchObject({
      text: "Body",
      ocr: true,
      cropBounds: { y: -6, height: 20 },
    });
  }
});
it("separates tightly led body lines, including below a large heading", () => {
  const rows = [
    span("first line", 0, 30, 10, 100),
    span("second line", 0, 39.5, 10, 100),
  ];
  expect(hasVisualMath(rows)).toBe(false);
  expect(hasVisualMath([span("HEADING", 0, 17, 30, 100), ...rows])).toBe(false);
});
it("reassembles split words and split raised citations before testing stacks", () => {
  const previous = span("previous line", 0, 10.5, 10, 100);
  expect(
    hasVisualMath([
      previous,
      span("result", 0, 20, 10, 30),
      span("s", 30, 20, 10, 5),
      span("1", 35, 16, 7, 4),
    ]),
  ).toBe(false);
  expect(
    hasVisualMath([
      previous,
      span("models", 0, 20, 10, 30),
      span("2", 38, 16, 7, 4),
      span(",", 34, 16, 7, 4),
      span("1", 30, 16, 7, 4),
    ]),
  ).toBe(false);
});
it("exempts only a single superscript level and prefers an attached word over a closer row", () => {
  const word = span("models", 0, 20, 10, 30);
  const mark = span("1", 30, 15, 7, 4);
  expect(hasVisualMath([span("previous", 0, 10.5, 10, 100), word, mark])).toBe(
    false,
  );
  expect(hasVisualMath([word, mark, span("2", 34, 13, 5, 3)])).toBe(true);
});
it("recognizes raised type close to body size and split negative exponents", () => {
  expect(hasVisualMath([span("R"), span("3", 10, 6, 9)])).toBe(true);
  expect(
    hasVisualMath([span("x"), span("−", 10, 6, 9), span("2", 20, 6, 9)]),
  ).toBe(true);
});
it.each([0, 4])(
  "assigns a straddling delimiter of width %i only once",
  (width) => {
    const lower = { ...region, bounds: { ...region.bounds, y: 14 } };
    const { blocks } = readingRegions(
      [region, lower],
      [span("⎛", 10, 18, 20, width)],
    );
    expect(blocks.map((b) => !!b.ocr)).toEqual([true, false]);
    expect(blocks[0].cropBounds).toEqual({ x: 0, y: 2, width: 40, height: 12 });
  },
);
it("assigns a tied inline detection to just one paragraph", () => {
  const lower = { ...region, bounds: { ...region.bounds, y: 12 } };
  const inline = {
    ...region,
    label: "inline_formula",
    bounds: { x: 10, y: 7, width: 10, height: 10 },
  };
  expect(
    readingRegions([region, lower, inline], []).blocks.map((b) => !!b.ocr),
  ).toEqual([true, false]);
});
it("clips expanded crops and pixel padding to same-column siblings", async () => {
  const canvas = createCanvas(100, 100);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "red";
  ctx.fillRect(0, 2, 40, 10);
  ctx.fillStyle = "blue";
  ctx.fillRect(0, 14, 40, 10);
  const boxes = [
    { x: 0, y: 0.02, width: 0.4, height: 0.1 },
    { x: 0, y: 0.14, width: 0.4, height: 0.1 },
    { x: 0.6, y: 0.12, width: 0.4, height: 0.02 },
  ];
  const regions = boxes.map((bounds) => ({ ...region, bounds }));
  const { blocks } = readingRegions(regions, [
    { text: "⎛", bounds: { x: 0.1, y: 0.02, width: 0, height: 0.2 } },
    { text: "⎝", bounds: { x: 0.2, y: 0.05, width: 0.04, height: 0.19 } },
  ]);
  for (const [i, block] of blocks.slice(0, 2).entries()) {
    expect(block.ocr).toBe(true);
    const image = await loadImage(
      cropPNG(canvas, block.cropBounds!, {
        anchor: block.bounds,
        siblings: blocks,
      }),
    );
    const pixels = createCanvas(image.width, image.height).getContext("2d");
    pixels.drawImage(image, 0, 0);
    const rgba = pixels.getImageData(0, 0, image.width, image.height).data;
    expect(rgba.some((v, k) => k % 4 === (i ? 0 : 2) && v > 0)).toBe(false);
    expect(rgba.some((v, k) => k % 4 === (i ? 2 : 0) && v > 0)).toBe(true);
    expect(image.height).toBe(i ? 15 : 14);
  }
});
it("exempts Unicode superscript digits on a split word", () => {
  for (const digit of "⁰¹²³⁴⁵⁶⁷⁸⁹") {
    expect(
      hasVisualMath([
        span("result", 0, 10, 10, 30),
        span("s", 30, 10, 10, 5),
        span(digit, 35, 6, 7),
      ]),
    ).toBe(false);
  }
});
it("preserves a fifth-em word space before a variable with an exponent", () => {
  for (const digit of ["3", "³"]) {
    expect(
      hasVisualMath([
        span("Let", 0, 10, 10, 15),
        span("R", 17),
        span(digit, 27, 6, 7),
      ]),
    ).toBe(true);
  }
});
it("keeps pixel padding out of a sibling ending at 0.1 + 0.2", async () => {
  const canvas = createCanvas(100, 100);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "red";
  ctx.fillRect(0, 10, 100, 20);
  ctx.fillStyle = "blue";
  ctx.fillRect(0, 30, 100, 20);
  const upper = { x: 0, y: 0.1, width: 1, height: 0.2 };
  const lower = { ...upper, y: 0.3 };
  const siblings = [{ bounds: upper }, { bounds: lower }];
  for (const [i, anchor] of [upper, lower].entries()) {
    const image = await loadImage(
      cropPNG(canvas, anchor, { anchor, siblings }),
    );
    const pixels = createCanvas(image.width, image.height).getContext("2d");
    pixels.drawImage(image, 0, 0);
    const rgba = pixels.getImageData(0, 0, image.width, image.height).data;
    expect(rgba.some((v, k) => k % 4 === (i ? 0 : 2) && v > 0)).toBe(false);
    expect(image.height).toBe(23);
  }
});
