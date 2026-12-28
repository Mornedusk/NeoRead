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
