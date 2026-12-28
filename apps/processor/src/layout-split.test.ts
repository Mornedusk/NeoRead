import { expect, it } from "vitest";
import { readingRegions } from "./layout";
const formula = {
  label: "display_formula",
  confidence: 0.99,
  order: 0,
  bounds: { x: 0.05, y: 0.2, width: 0.9, height: 0.05 },
};
const span = (text: string, x: number, width = 0.24) => ({
  text,
  bounds: { x, y: 0.21, width, height: 0.03 },
});
it("assigns each exercise to its own crop", () => {
  const { blocks } = readingRegions(
    [formula],
    [span("1. x=1", 0.07), span("2. y=2", 0.65)],
  );
  expect(blocks.map((b) => b.text)).toEqual(["1. x=1", "2. y=2"]);
});
it("keeps numbers, matrices and spanning expressions whole", () => {
  for (const spans of [
    [span("x=1", 0.07), span("(1)", 0.89, 0.05)],
    [span("[x=1", 0.07), span("y=2]", 0.65)],
    [span("x=1", 0.07), span("y=2", 0.65), span("+", 0.24, 0.5)],
  ]) {
    expect(readingRegions([formula], spans).blocks).toHaveLength(1);
  }
});

it("requires same-row exercise labels and rejects systems", () => {
  const left = span("1. x=1", 0.07),
    right = span("2. y=2", 0.65);
  for (const pair of [
    [span("f(x)=x", 0.07), span("x>0", 0.65)],
    [span("x=1", 0.07), span("y=2", 0.65)],
    [span("1. \\begin{cases}x=1", 0.07), span("2. y=2\\end{cases}", 0.65)],
    [
      { ...left, bounds: { ...left.bounds, y: 0.2 } },
      { ...right, bounds: { ...right.bounds, y: 0.235, height: 0.014 } },
    ],
    [
      left,
      right,
      {
        ...span("z=3", 0.07),
        bounds: { x: 0.07, y: 0.235, height: 0.014, width: 0.24 },
      },
    ],
    [span("1. [x=1", 0.07), span("2. y=2]", 0.65)],
  ])
    expect(readingRegions([formula], pair).blocks).toHaveLength(1);
});
it("keeps the wrapped number in its own column", () => {
  const number = {
    text: "(2.1)",
    bounds: { x: 0.88, y: 0.26, width: 0.055, height: 0.02 },
  };
  const { blocks } = readingRegions(
    [
      formula,
      { ...formula, label: "formula_number", order: 1, bounds: number.bounds },
    ],
    [
      { ...span("1. x=1", 0.07), mathText: "1. x²=1" },
      { ...span("2. y=2", 0.65), mathText: "2. y²=2" },
      number,
    ],
  );
  expect(blocks).toHaveLength(2);
  const [left, right] = blocks;
  expect(left.bounds.x + left.bounds.width).toBeLessThanOrEqual(right.bounds.x);
  expect(left.text).toBe("1. x=1");
  expect(left.mathText).toBe("1. x²=1");
  expect(right.text).toContain("2. y=2");
  expect(right.text).toContain("(2.1)");
  expect(right.mathText).toContain("2. y²=2");
  expect(right.mathText).not.toContain("x");
});

it("preserves both rows of matrices and systems with a central gutter", () => {
  const region = { ...formula, bounds: { ...formula.bounds, height: 0.1 } };
  const row = (texts: string[], y: number) =>
    texts.map((text, i) => ({
      text,
      bounds: { x: i ? 0.65 : 0.07, y, width: 0.24, height: 0.03 },
    }));
  for (const [top, bottom] of [
    [
      ["1. a=1", "2. b=2"],
      ["c=3", "d=4"],
    ],
    [
      ["⎡ x", "y ⎤"],
      ["⎣ z", "w ⎦"],
    ],
  ]) {
    const { blocks } = readingRegions(
      [region],
      [...row(top, 0.21), ...row(bottom, 0.26)],
    );
    expect(blocks).toHaveLength(1);
    for (const cell of [...top, ...bottom])
      expect(blocks[0].text).toContain(cell);
  }
});

it("does not read decimal coefficients as exercise numbers", () => {
  const { blocks } = readingRegions(
    [formula],
    [span("1.5x=y", 0.07), span("2.5x>0", 0.65)],
  );
  expect(blocks).toHaveLength(1);
});
const column = (x: number, y: number, order: number) => ({
  ...formula,
  order,
  bounds: { x, y, width: 0.29, height: 0.03 },
});
const loose = (text: string, x: number, y: number) => ({
  text,
  bounds: { x, y, width: 0.05, height: 0.014 },
});
it("separates loose equation numbers on the same visual line", () => {
  const { blocks, unmatched } = readingRegions(
    [column(0.05, 0.2, 0), column(0.53, 0.2, 1)],
    [loose("(1)", 0.4, 0.21), loose("(2)", 0.85, 0.21)],
  );
  expect(blocks.map((b) => b.text)).toEqual(["(1)", "(2)"]);
  expect(unmatched).toBe("");
  expect(blocks[0].bounds.width).toBeCloseTo(0.4);
});
it("prefers the upper right owner over a distant same-row left formula", () => {
  const left = column(0.05, 0.25, 0),
    right = column(0.55, 0.2, 1);
  for (const regions of [
    [left, right],
    [right, left],
  ]) {
    const { blocks } = readingRegions(regions, [loose("(2.1)", 0.85, 0.25)]);
    expect(blocks.find((b) => b.bounds.x === 0.05)?.bounds).toEqual(
      left.bounds,
    );
    expect(blocks.find((b) => b.bounds.x === 0.55)?.text).toBe("(2.1)");
  }
});

it("rejects a two-row group even when its tallest spans line up", () => {
  const group = [
    { text: "1. x", bounds: { x: 0.07, y: 0.2, width: 0.1, height: 0.03 } },
    { text: "=1", bounds: { x: 0.17, y: 0.21, width: 0.14, height: 0.031 } },
    { text: "2. y=2", bounds: { x: 0.65, y: 0.22, width: 0.24, height: 0.03 } },
  ];
  expect(readingRegions([formula], group).blocks).toHaveLength(1);
});

it("keeps a slightly lower wrapped label in its own column", () => {
  const left = column(0.05, 0.25, 0),
    right = column(0.55, 0.2, 1);
  const { blocks } = readingRegions(
    [left, right],
    [loose("(2.1)", 0.85, 0.252)],
  );
  expect(blocks[0].bounds).toEqual(left.bounds);
  expect(blocks[1].text).toBe("(2.1)");
  const alone = readingRegions([left], [loose("(2.1)", 0.85, 0.252)]);
  expect(alone.blocks[0].bounds).toEqual(left.bounds);
});
