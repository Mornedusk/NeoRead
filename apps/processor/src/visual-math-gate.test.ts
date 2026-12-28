import { expect, it } from "vitest";
import { readingRegions, type TextSpan } from "./layout";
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
