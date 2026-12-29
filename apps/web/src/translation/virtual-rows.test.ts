import { expect, it } from "vitest";
import { estimateRow, VirtualRows } from "./virtual-rows";

it.each([
  [0.4, 1000, (1000 * 0.4) / 0.75],
  [0.85, 1000, 1000],
  [0.08, 800, 160],
  [0.08, 120, 120],
])(
  "estimates the reserved crop at page fraction %s in a %spx pane",
  (width, pane, reserved) => {
    const block = {
      id: "fig",
      page: 1,
      label: "image",
      text: "",
      image: "fig.png",
      bounds: { x: 0, y: 0, width, height: 0.2 },
    };
    const ratio = (0.75 * width) / block.bounds.height;
    expect(estimateRow(block, pane, 16, 1.5, 1, 0.75)).toBeCloseTo(
      20 + reserved / ratio,
    );
  },
);

it.each([42, 500, 1000])(
  "keeps page %i at the same viewport pixel through late measurements",
  (page) => {
    const rows = new VirtualRows(
      Array.from({ length: 15000 }, (_, i) => 50 + (i % 80)),
    );
    const i = (page - 1) * 15;
    let y = rows.top(i) + rows.height(i) * 0.25;
    expect(rows.at(y)).toBe(i);
    y += rows.measure(
      [
        [i - 1, 421.5],
        [i, 370],
        [0, 30],
        [i + 1, 999],
      ],
      i,
      0.25,
    );
    expect(y).toBe(rows.top(i) + rows.height(i) * 0.25);
    expect(rows.at(y)).toBe(i);
    expect(rows.at(rows.top(i))).toBe(i);
    expect(rows.at(rows.top(i) - 0.1)).toBe(i - 1);
  },
);
it("bounds fast and slow windows independently of book length", () => {
  for (const size of [6347, 15000]) {
    const rows = new VirtualRows(Array(size).fill(40));
    for (const delta of [-10000, 0, 10000]) {
      for (let y = 0; y < size * 40; y += 731) {
        const { start, end } = rows.window(y, 1440, delta);
        expect(end - start).toBeLessThanOrEqual(141);
        expect(start).toBeLessThanOrEqual(rows.at(y));
        expect(end).toBeGreaterThan(rows.at(y + 1440));
      }
    }
  }
});

it("excludes TOC leaders from narrow row estimates", () => {
  const title = "Index";
  const block = {
    id: "b",
    label: "content",
    page: 1,
    bounds: { x: 0, y: 0, width: 1, height: 1 },
    text: title + ".".repeat(124) + "465",
  };
  for (const columns of [1, 2] as const) {
    expect(
      estimateRow(
        { ...block, toc: { title, page: "465" } },
        120,
        16,
        1.5,
        columns,
      ),
    ).toBe(estimateRow({ ...block, text: title }, 120, 16, 1.5, columns));
  }
});
