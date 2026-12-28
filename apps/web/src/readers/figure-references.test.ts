import { expect, it } from "vitest";
import type { PDFBlock } from "@neoread/core";
import { figureReferences, figureTarget } from "./figure-references";
const block = (
  id: string,
  label: string,
  text: string,
  x = 0.1,
  y = 0.1,
): PDFBlock => ({
  id,
  label,
  text,
  page: 1,
  bounds: { x, y, width: 0.3, height: 0.2 },
});
it("recognizes English, bracketed, Chinese, supplementary and subfigure references", () => {
  expect(
    figureReferences(
      "如图三，Figure 3, figure[12], Fig. 2(a), 图十二、Figure S1、Figure 2.1。",
    ).map((r) => r.label),
  ).toEqual(["3", "3", "12", "2", "12", "s1", "2.1"]);
  expect(figureReferences("[3] configuration 4 Figure 12word")).toEqual([]);
});
it("resolves only caption identities and never selects a matching body paragraph", () => {
  const image = {
    ...block("image", "image", ""),
    caption: "Figure 3. Results",
  };
  const body = block("body", "text", "Figure 3 illustrates the result.");
  expect(figureTarget([body, image], "3")).toBe(image);
  expect(figureTarget([body, image], "1")).toBeUndefined();
  expect(
    figureTarget([body, image, { ...image, id: "duplicate" }], "3"),
  ).toBeUndefined();
});
it("associates a separate caption with the adjacent image in the same column", () => {
  const image = block("image", "chart", "");
  const other = block("other", "image", "", 0.6);
  const caption = block("caption", "figure_title", "图三 实验结果", 0.1, 0.31);
  expect(figureTarget([other, caption, image], "3")).toBe(image);
  expect(figureTarget([other, caption], "3")).toBeUndefined();
  expect(figureTarget([{ ...image, page: 2 }, caption], "3")).toBeUndefined();
});

it.each([
  "Supplementary Figure S1. Results",
  "supplementary Fig. S1. Results",
  "Supplemental Figure S1. Results",
  "  Supplementary\nFigure S1. Results  ",
])("resolves supplementary captions: %s", (caption) => {
  const image = { ...block("image", "image", ""), caption };
  expect(figureTarget([image], "s1")).toBe(image);
  expect(figureTarget([image], "1")).toBeUndefined();
  const separate = block("caption", "figure_title", caption, 0.1, 0.31);
  const uncaptioned = block("image", "image", "");
  expect(figureTarget([uncaptioned, separate], "s1")).toBe(uncaptioned);
});

it("rejects incidental supplementary mentions and ambiguous supplementary targets", () => {
  const image = {
    ...block("image", "image", ""),
    caption: "Results shown in Supplementary Figure S1.",
  };
  expect(figureTarget([image], "s1")).toBeUndefined();
  const target = { ...image, caption: "Supplementary Figure S1. Results" };
  expect(
    figureTarget([target, { ...target, id: "duplicate" }], "s1"),
  ).toBeUndefined();
});

it.each([
  ["Fig. 5(b). Then, the calibration equation was derived.", "5"],
  ["Figure 5a illustrates the result.", "5"],
  ["Fig. 2.1(c) shows the axes.", "2.1"],
])(
  "links a panel mention without treating it as a title: %s",
  (text, label) => {
    const mention = block("mention", "figure_title", text, 0.1, 0.31);
    const image = block("image", "image", "");
    const title = block(
      "title",
      "figure_title",
      `FIG. ${label}. (a) First panel`,
      0.44,
      0.1,
    );
    expect(figureReferences(text)[0].label).toBe(label);
    expect(figureTarget([image, mention, title], label)).toBe(image);
    expect(figureTarget([{ ...image, caption: text }], label)).toBeUndefined();
    expect(figureTarget([image, mention], label.split(".")[0])).toBeUndefined();
  },
);

it.each([0.06, 0.74])("matches a side caption at x=%s", (x) => {
  const image = block("image", "chart", "", 0.4);
  const title = block("title", "figure_title", "图五 实验结果", x);
  expect(figureTarget([title, image], "5")).toBe(image);
  expect(figureTarget([title, { ...image, page: 2 }], "5")).toBeUndefined();
  expect(
    figureTarget([title, { ...image, caption: "Figure 6: Other" }], "5"),
  ).toBeUndefined();
});

it("follows the row to the first panel or a single enclosing image in older manifests", () => {
  const panel = (x: number) => ({
    ...block(String(x), "image", ""),
    bounds: { x, y: 0.1, width: 0.19, height: 0.2 },
  });
  const first = panel(0.07),
    middle = panel(0.27),
    last = panel(0.47);
  const title = block("title", "figure_title", "Figure 4: Setup", 0.7);
  const row = [last, first, title, middle];
  expect(figureTarget(row, "4")).toBe(first);
  const stacked = block(
    "stacked",
    "figure_title",
    "Figure 4: Setup",
    0.05,
    0.32,
  );
  stacked.bounds.width = 0.65;
  expect(figureTarget([last, first, stacked, middle], "4")).toBe(first);
  const whole = {
    ...block("whole", "image", ""),
    bounds: { ...first.bounds, width: 0.59 },
  };
  expect(figureTarget([...row, whole], "4")).toBe(whole);
});

it("leaves a neighboring panel with its own closer caption", () => {
  const left = block("left", "image", "", 0.02);
  const right = block("right", "image", "", 0.34);
  const bottom = block("bottom", "figure_title", "Fig. 1: Left", 0.02, 0.31);
  const side = block("side", "figure_title", "Fig. 2: Right", 0.68);
  const page = [left, bottom, right, side];
  expect(figureTarget(page, "1")).toBe(left);
  expect(figureTarget(page, "2")).toBe(right);
});

it("resolves tied adjacent panels under one shared title, but not duplicate or opposite crops", () => {
  const a = block("a", "chart", "");
  const b = block("b", "chart", "", 0.42, 0.103);
  const title = block(
    "title",
    "figure_title",
    "Figure 2: Comparison",
    0.1,
    0.32,
  );
  title.bounds.width = 0.64;
  expect(figureTarget([b, title, a], "2")).toBe(a);
  expect(figureTarget([a, title, { ...a, id: "copy" }], "2")).toBeUndefined();
  const below = block("below", "image", "", 0.1, 0.54);
  expect(figureTarget([a, title, below], "2")).toBeUndefined();
  const distant = block("other", "image", "", 0.6);
  expect(figureTarget([a, title, distant], "2")).toBeUndefined();
});

it("does not cross prose or another caption or accept a diagonal near miss", () => {
  const image = block("image", "chart", "");
  const title = block("title", "figure_title", "Fig. 2: Results", 0.5);
  const separator = block("middle", "text", "Body", 0.42);
  separator.bounds.width = 0.05;
  expect(figureTarget([image, separator, title], "2")).toBeUndefined();
  expect(
    figureTarget(
      [
        image,
        { ...separator, label: "figure_title", text: "Fig. 1: Other" },
        title,
      ],
      "2",
    ),
  ).toBeUndefined();
  expect(
    figureTarget([title, block("diag", "image", "", 0.1, 0.31)], "2"),
  ).toBeUndefined();
  expect(figureTarget([title], "2")).toBeUndefined();
});
