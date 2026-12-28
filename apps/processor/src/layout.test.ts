import { describe, expect, it } from "vitest";
import { assignText, decodeRegions, isAsset, type TextSpan } from "./layout";
import { fixedText } from "./layout-text";
import { labels } from "./layout-regions";

function outputs(rows: number[][]) {
  const count = rows.length;
  return {
    detections: Float32Array.from(rows.flat()),
    queries: BigInt64Array.from(rows.map((_, i) => BigInt(i))),
    relative: new Float32Array(count ** 2),
    successor: new Float32Array(count ** 2),
  };
}

// Compact fixtures: class, score, rectangle, desired relative rank.
function rectangles(data: number[], width: number, height: number) {
  const rows = [],
    ranks: number[] = [];
  for (let i = 0; i < data.length; i += 7) {
    const [label, score, x, y, right, bottom, rank] = data.slice(i, i + 7);
    rows.push([label, score, x, y, right, y, right, bottom, x, bottom]);
    ranks.push(rank);
  }
  const result = outputs(rows);
  result.relative.set(ranks.flatMap((a) => ranks.map((b) => b - a)));
  return decodeRegions(result, width, height);
}

describe("PP-DocLayoutV4", () => {
  it("clips the envelope of all four corners and uses post-sigmoid scores", () => {
    const result = outputs([
      [3, 0.25, 5, 20, 95, -1, 105, 90, -1, 110],
      [22, 0.49, 0, 0, 50, 0, 50, 50, 0, 50],
      [14, 0.7, 0, 0, 100, 0, 100, 200, 0, 200],
      [25, 0.9, 5, 20, 95, 20, 95, 100, 5, 100],
      [21, 0.9, 101, 5, 110, 5, 110, 100, 101, 100],
    ]);
    expect(decodeRegions(result, 100, 200)).toEqual([
      {
        label: "chart",
        order: 0,
        confidence: 0.25,
        bounds: { x: 0, y: 0, width: 1, height: 0.55 },
      },
    ]);
    expect(decodeRegions(result, 100, 200, 0.3)).toEqual([]);
  });

  it("maps sparse query IDs before cross-class suppression and ignores filtered queries", () => {
    const result = outputs([
      [22, 0.93, 0, 0, 50, 0, 50, 20, 0, 20],
      [21, 0.85, 0, 0, 50, 0, 50, 20, 0, 20],
      [6, 0.81, 0, 30, 50, 30, 50, 50, 0, 50],
      [22, 0.1, 0, 60, 50, 60, 50, 70, 0, 70],
    ]);
    result.queries.set([1n, 1n, 3n, 0n]);
    result.successor[3 * 4 + 1] = 5;
    result.successor[1 * 4 + 0] = 8;
    expect(
      decodeRegions(result, 100, 100).map((r) => [r.label, r.order]),
    ).toEqual([
      ["doc_title", 0],
      ["text", 1],
    ]);
  });

  it("breaks the weakest cycle edge and keeps the chain together across component votes", () => {
    const result = outputs(
      [0, 1, 2, 3].map((i) => [22, 0.8, i, 0, i + 1, 0, i + 1, 1, i, 1]),
    );
    // 2 -> 0 -> 1 -> 2. Node 3 precedes the entire component.
    result.successor[2 * 4] = 4;
    result.successor[1] = 3;
    result.successor[1 * 4 + 2] = 0.1;
    for (let i = 0; i < 3; i++) {
      result.relative[3 * 4 + i] = 10000;
      result.relative[i * 4 + 3] = -10000;
    }
    expect(decodeRegions(result, 4, 1).map((r) => r.bounds.x)).toEqual([
      0.75, 0.5, 0, 0.25,
    ]);
  });

  it("uses relative Borda scores only among ready nodes, then query ID for ties", () => {
    const result = outputs(
      [0, 1, 2, 3].map((i) => [22, 0.8, i, 0, i + 1, 0, i + 1, 1, i, 1]),
    );
    for (let i = 0; i < 3; i++) result.successor[i * 4 + 3] = 1;
    result.relative[2 * 4 + 0] = 2;
    result.relative[0 * 4 + 2] = -2;
    result.relative[2 * 4 + 1] = 2;
    result.relative[1 * 4 + 2] = -2;
    result.relative[0 * 4 + 3] = -10;
    expect(decodeRegions(result, 4, 1).map((r) => r.bounds.x)).toEqual([
      0.5, 0, 0.25, 0.75,
    ]);
  });

  it("rejects inconsistent order tensors and invalid query indices", () => {
    const result = outputs([[22, 0.9, 0, 0, 1, 0, 1, 1, 0, 1]]);
    expect(() =>
      decodeRegions({ ...result, relative: new Float32Array() }, 1, 1),
    ).toThrow("尺寸");
    result.queries[0] = 1n;
    expect(() => decodeRegions(result, 1, 1)).toThrow("索引");
  });
});

describe("layout boundary", () => {
  const formula = {
    label: "display_formula",
    confidence: 1,
    order: 0,
    bounds: { x: 0.2, y: 0.4, width: 0.5, height: 0.06 },
  };
  const prose = {
    label: "text",
    confidence: 1,
    order: 1,
    bounds: { x: 0, y: 0.46, width: 1, height: 0.15 },
  };
  const piece = {
    text: "\uf8f0 ⎦",
    bounds: { x: 0.3, y: 0.462, width: 0.04, height: 0.012 },
  };

  it("assigns construction pieces across a small vertical gap only in the formula's column", () => {
    const spans = [
      piece,
      { text: "Here", bounds: { ...piece.bounds, x: 0.35 } },
      { text: "⎣", bounds: { ...piece.bounds, x: 0.1 } },
      { text: "\uf8fb", bounds: { ...piece.bounds, y: 0.5 } },
    ];
    const regions = [formula, prose];
    const fresh = readingRegions(regions, spans);
    const repaired = fixedText(regions, spans);
    for (const blocks of [fresh.blocks, repaired.fields])
      expect(blocks.map((b) => b.text)).toEqual([piece.text, "Here"]);
    expect(fresh.unmatched).toBe("⎣ \uf8fb");
    expect(repaired.unmatched).toBe(fresh.unmatched);
    const inline = { ...prose, label: "inline_formula" };
    expect(assignText([prose, inline], [piece]).texts).toEqual([
      "",
      piece.text,
    ]);
  });

  it("never assigns isolated construction pieces to non-formula labels", () => {
    const regions = labels
      .filter((l) => l !== "display_formula" && l !== "inline_formula")
      .map((label) => ({ ...prose, label }));
    const { fields, unmatched } = fixedText(regions, [piece]);
    expect(fields.every((f) => !f.text && !f.mathText)).toBe(true);
    expect(unmatched).toBe(piece.text);
  });

  it("does not expand a formula to capture a distant piece as its equation number", () => {
    const orphan = { ...piece, bounds: { ...piece.bounds, x: 0.85, y: 0.43 } };
    const { blocks, unmatched } = readingRegions([formula], [orphan]);
    expect(blocks[0].bounds).toEqual(formula.bounds);
    expect(unmatched).toBe(piece.text);
  });

  it("removes C0 and C1 residue before measuring plain and scripted text", () => {
    const controls = Array.from({ length: 160 }, (_, i) => i)
      .filter(
        (i) => i < 9 || i === 11 || i === 12 || (i > 13 && i < 32) || i >= 127,
      )
      .map((i) => String.fromCharCode(i))
      .join("");
    const spans = [
      { text: controls, bounds: piece.bounds },
      {
        text: "He" + controls + "re\tis\nx",
        mathText: "He" + controls + "re\ris\tx",
        bounds: piece.bounds,
      },
      { text: "i", bounds: { x: 0.35, y: 0.466, width: 0.01, height: 0.008 } },
    ];
    for (const fields of [
      fixedText([prose], spans).fields,
      readingRegions([prose], spans).blocks,
    ])
      expect(fields[0]).toMatchObject({
        text: "Here is x i",
        mathText: "Here is x_{i}",
      });
  });

  it("uses type size to keep a short summation sign out of its own upper limit", () => {
    const base = { x: 0.1, y: 0.5, width: 0.01, height: 0.02 };
    const spans = [
      { text: "q · k =", bounds: base },
      { text: "∑", em: 0.02, bounds: { ...base, x: 0.2, height: 0.01284 } },
      { text: "d", bounds: { ...base, x: 0.21, y: 0.495, height: 0.012 } },
      { text: "i=1", bounds: { ...base, x: 0.22, y: 0.513, height: 0.012 } },
      { text: "q", bounds: { ...base, x: 0.3 } },
    ];
    expect(fixedText([prose], spans).fields[0].mathText).toBe(
      "q · k = ∑^{d}_{i=1} q",
    );
  });

  it("rejects invalid boxes, clips coordinates and retains logical reading order", () => {
    const regions = rectangles(
      [
        22,
        0.9,
        -2,
        20,
        70,
        40,
        2,
        21,
        0.8,
        10,
        0,
        90,
        18,
        1,
        3,
        0.99,
        NaN,
        0,
        100,
        10,
        0,
        22,
        0.4,
        0,
        0,
        50,
        50,
        0,
      ],
      100,
      100,
    );
    expect(regions.map((r) => r.label)).toEqual(["table", "text"]);
    expect(regions[1].bounds.x).toBe(0);
  });
  it("suppresses duplicate detections without dropping separate nearby blocks", () => {
    expect(
      rectangles(
        [
          21, 0.9, 0, 0, 80, 30, 0, 21, 0.8, 1, 1, 80, 30, 1, 21, 0.8, 0, 35,
          80, 70, 2,
        ],
        100,
        100,
      ),
    ).toHaveLength(2);
  });
  it("preserves unmatched text and does not duplicate spans in overlapping blocks", () => {
    const regions = rectangles(
      [22, 0.9, 0, 0, 50, 50, 0, 22, 0.8, 20, 20, 70, 70, 1],
      100,
      100,
    );
    const result = assignText(regions, [
      { text: "shared", bounds: { x: 0.3, y: 0.3, width: 0.1, height: 0.1 } },
      { text: "outside", bounds: { x: 0.8, y: 0.8, width: 0.1, height: 0.1 } },
    ]);
    expect(result.texts.join(" ").match(/shared/g)).toHaveLength(1);
    expect(result.unmatched).toBe("outside");
  });
});

import { readingRegions } from "./layout";
it("keeps inline symbols in prose and groups panels under their shared numbered caption", () => {
  const r = rectangles(
    [
      3, 0.9, 10, 10, 30, 30, 0, 3, 0.9, 60, 10, 80, 30, 1, 7, 0.9, 8, 33, 83,
      40, 2, 22, 0.9, 10, 50, 80, 70, 3, 15, 0.9, 20, 55, 25, 60, 4,
    ],
    100,
    100,
  );
  const { blocks } = readingRegions(r, [
    {
      text: "Figure 1: comparison",
      bounds: { x: 0.1, y: 0.34, width: 0.7, height: 0.05 },
    },
    { text: "prose", bounds: { x: 0.1, y: 0.51, width: 0.1, height: 0.05 } },
    { text: "x", bounds: { x: 0.2, y: 0.55, width: 0.05, height: 0.05 } },
  ]);
  expect(blocks).toHaveLength(3);
  expect(blocks[0].members).toEqual([0, 1]);
  expect(blocks[0].bounds.height).toBeCloseTo(0.2);
  expect(blocks[1].bounds).toEqual(r[2].bounds);
  expect(blocks[1].text).toBe("Figure 1: comparison");
  expect(blocks[2].text).toBe("prose x");
});
it("does not merge neighboring figures with different captions", () => {
  const r = rectangles(
    [
      3, 0.9, 5, 5, 40, 20, 0, 3, 0.9, 60, 5, 90, 20, 1, 7, 0.9, 5, 23, 40, 30,
      2, 7, 0.9, 60, 23, 90, 30, 3,
    ],
    100,
    100,
  );
  const { blocks } = readingRegions(r, [
    {
      text: "Figure 1: left",
      bounds: { x: 0.06, y: 0.24, width: 0.3, height: 0.05 },
    },
    {
      text: "Figure 2: right",
      bounds: { x: 0.61, y: 0.24, width: 0.28, height: 0.05 },
    },
  ]);
  expect(blocks).toHaveLength(4);
  expect(blocks.filter((b) => b.members).map((b) => b.members?.length)).toEqual(
    [1, 1],
  );
});

it("does not absorb an adjacent uncaptioned chart into a narrow caption", () => {
  const r = rectangles(
    [
      3, 0.9, 52, 10, 71, 20, 0, 3, 0.9, 72, 10, 91, 20, 1, 7, 0.9, 51, 22, 71,
      25, 2,
    ],
    100,
    100,
  );
  const { blocks } = readingRegions(r, [
    {
      text: "Figure 11: first chart",
      bounds: { x: 0.52, y: 0.23, width: 0.18, height: 0.01 },
    },
  ]);
  expect(blocks).toHaveLength(3);
  expect(blocks.find((b) => b.members)?.bounds.width).toBeLessThan(0.22);
});

describe("side captions", () => {
  it.each(["left", "right"])(
    "chains panels away from a %s caption and orders the pair as one row",
    (side) => {
      const regions = rectangles(
        [
          7, 0.95, 72, 18, 94, 22, 0, 14, 0.93, 6, 10, 25, 30, 1, 22, 0.95, 6,
          33, 42, 42, 2, 14, 0.84, 26, 10, 46, 30, 3, 14, 0.91, 45, 10, 68, 30,
          4,
        ],
        100,
        100,
      );
      if (side === "left")
        for (const { bounds: b } of regions) b.x = 1 - b.x - b.width;
      const { blocks } = readingRegions(regions, [
        { bounds: regions[0].bounds, text: "FIG. 4. Apparatus" },
        { bounds: regions[2].bounds, text: "Following paragraph" },
      ]);
      expect(blocks.map((b) => b.label)).toEqual([
        "image",
        "figure_title",
        "text",
      ]);
      expect(blocks[0].members).toEqual([1, 3, 4]);
      expect(blocks[0].bounds.width).toBeCloseTo(0.62);
      expect(blocks[1].bounds).toEqual(regions[0].bounds);
    },
  );

  it("collapses overlapping panel detections and their parent into a single crop", () => {
    const regions = rectangles(
      [
        14, 0.91, 7, 78, 31, 87, 0, 14, 0.88, 7, 78, 58, 96, 1, 14, 0.8, 34, 78,
        58, 87, 2, 14, 0.83, 34, 88, 56, 96, 3, 7, 0.9, 62, 85, 93, 89, 4,
      ],
      100,
      100,
    );
    const { blocks } = readingRegions(regions, [
      { bounds: regions[4].bounds, text: "Fig. 3. Probes" },
    ]);
    expect(blocks).toHaveLength(2);
    expect(blocks[0].members).toEqual([0, 1, 2, 3]);
    expect(blocks[0].bounds).toEqual(regions[1].bounds);
  });

  it("retains weak heat maps only with a whole-figure caption", () => {
    const regions = rectangles(
      [
        14, 0.48, 7, 8, 38, 46, 0, 14, 0.42, 39, 8, 67, 46, 1, 7, 0.9, 71, 23,
        93, 30, 2,
      ],
      100,
      100,
    );
    const read = (text: string) =>
      readingRegions(regions, [{ text, bounds: regions[2].bounds }]).blocks;
    expect(read("FIG. 10. Profiles")[0].members).toEqual([0, 1]);
    expect(read("Fig. 10(b). Then, the profiles change.")).toHaveLength(1);
    expect(read("Figure 10a shows the profiles.")).toHaveLength(1);
  });

  it.each(["text", "figure_title"] as const)(
    "does not chain across intervening %s",
    (label) => {
      const regions = rectangles(
        [
          [3, 0.9, 5, 10, 34, 30, 0],
          [labels.indexOf(label), 0.9, 35, 16, 37, 24, 1],
          [3, 0.95, 38, 10, 66, 30, 2],
          [7, 0.9, 70, 16, 94, 24, 3],
        ].flat(),
        100,
        100,
      );
      const { blocks } = readingRegions(regions, [
        {
          bounds: regions[1].bounds,
          text: label === "text" ? "Body" : "Table 2: Other",
        },
        { bounds: regions[3].bounds, text: "Fig. 1: Plot" },
      ]);
      expect(blocks.filter((b) => b.label === "chart")).toHaveLength(2);
      expect(blocks.filter((b) => b.members).map((b) => b.members)).toEqual([
        [2],
      ]);
    },
  );

  it("does not chain across rows or through the caption to the opposite side", () => {
    const regions = rectangles(
      [
        3, 0.41, 6, 4, 40, 14, 0, 3, 0.9, 6, 15, 40, 35, 1, 7, 0.95, 42, 22, 61,
        28, 2, 3, 0.4, 67, 15, 90, 35, 3,
      ],
      100,
      100,
    );
    const { blocks } = readingRegions(regions, [
      { bounds: regions[2].bounds, text: "Fig. 1: Left" },
    ]);
    expect(blocks).toHaveLength(2);
    expect(blocks[0].members).toEqual([1]);
  });
});

it("expands a grouped crop to include full subfigure captions", () => {
  const r = rectangles(
    [
      3, 0.9, 15, 5, 40, 20, 0, 7, 0.9, 10, 21, 41, 25, 1, 7, 0.9, 15, 28, 40,
      32, 2,
    ],
    100,
    100,
  );
  const { blocks } = readingRegions(r, [
    {
      text: "(a) wide subcaption",
      bounds: { x: 0.11, y: 0.22, width: 0.29, height: 0.02 },
    },
    {
      text: "Figure 1: main",
      bounds: { x: 0.16, y: 0.29, width: 0.23, height: 0.02 },
    },
  ]);
  expect(blocks).toHaveLength(2);
  expect(blocks[0].bounds.x).toBe(0.1);
  expect(blocks[0].bounds.width).toBeCloseTo(0.31);
});

it("chains weak stacked panels above a two-column caption into one figure", () => {
  const r = rectangles(
    [
      // A, B (weak), C stacked; a weak whole-figure box; a stray weak image.
      3, 0.55, 15, 6, 85, 14, 0, 3, 0.45, 15, 15, 85, 39, 1, 14, 0.55, 15, 40,
      85, 81, 2, 14, 0.48, 14, 6, 87, 82, 3, 7, 0.9, 6, 82, 49, 88, 4, 7, 0.9,
      50, 82, 93, 88, 5, 14, 0.4, 60, 90, 90, 98, 6,
    ],
    100,
    100,
  );
  expect(r).toHaveLength(6);
  const { blocks } = readingRegions(r, [
    {
      text: "Fig. 2 | Variation in Spike. A Entropy.",
      bounds: { x: 0.07, y: 0.83, width: 0.4, height: 0.04 },
    },
    {
      text: "B Scatter. C Structures.",
      bounds: { x: 0.51, y: 0.83, width: 0.4, height: 0.04 },
    },
  ]);
  const figures = blocks.filter((b) => ["chart", "image"].includes(b.label));
  expect(figures).toHaveLength(1);
  expect(figures[0].members).toEqual([0, 1, 2]);
  expect(figures[0].bounds.y).toBeCloseTo(0.06);
  expect(figures[0].bounds.height).toBeCloseTo(0.75);
});

it("keeps the lines and indentation of algorithm blocks", () => {
  const region = (label: string, y: number) => ({
    label,
    confidence: 1,
    order: 0,
    bounds: { x: 0.05, y, width: 0.6, height: 0.2 },
  });
  // Every glyph is 0.005 wide, so a 0.025 gap is five spaces.
  const span = (text: string, x: number, y: number) => ({
    text,
    bounds: { x, y, width: text.length * 0.005, height: 0.01 },
  });
  const { texts } = assignText(
    [region("algorithm", 0.05), region("text", 0.5)],
    [
      span("2", 0.1, 0.14),
      span("latch(record)", 0.15, 0.14),
      span("Algorithm 1: Read phase", 0.1, 0.1),
      span("1", 0.1, 0.12),
      span("Function read(txn, record)", 0.13, 0.12),
      span("Prose wraps", 0.1, 0.55),
      span("onto one line.", 0.1, 0.57),
    ],
  );
  expect(texts[0]).toBe(
    "Algorithm 1: Read phase\n1     Function read(txn, record)\n2         latch(record)",
  );
  expect(texts[1]).toBe("Prose wraps onto one line.");
});

it("keeps algorithm regions as standalone image assets with searchable text", () => {
  const regions = rectangles([1, 0.886, 10, 10, 90, 70, 0], 100, 100);
  const { blocks } = readingRegions(regions, [
    {
      text: "Algorithm 1: Read phase",
      bounds: { x: 0.12, y: 0.12, width: 0.5, height: 0.03 },
    },
    {
      text: "latch(record)",
      bounds: { x: 0.15, y: 0.2, width: 0.3, height: 0.03 },
    },
  ]);
  expect(blocks).toHaveLength(1);
  expect(blocks[0].label).toBe("algorithm");
  expect(blocks[0].text).toContain("latch(record)");
  expect(isAsset(blocks[0].label)).toBe(true);
});

it("keeps a table caption above the table as a separate paragraph at its original bounds", () => {
  const raw = rectangles(
    [7, 0.9, 10, 10, 90, 20, 0, 21, 0.9, 10, 22, 90, 65, 1],
    100,
    100,
  );
  const { blocks } = readingRegions(raw, [
    {
      text: "Table 5: Results",
      bounds: { x: 0.1, y: 0.11, width: 0.6, height: 0.08 },
    },
    {
      text: "Model 90.1",
      bounds: { x: 0.1, y: 0.3, width: 0.6, height: 0.08 },
    },
  ]);
  expect(blocks).toHaveLength(2);
  expect(blocks[0]).toMatchObject({
    label: "figure_title",
    text: "Table 5: Results",
    bounds: raw[0].bounds,
  });
  expect(blocks[1]).toMatchObject({
    label: "table",
    text: "Model 90.1",
    bounds: raw[1].bounds,
  });
  expect(blocks[1].caption).toBeUndefined();
});

describe("caption ownership", () => {
  const region = (
    label: string,
    order: number,
    y: number,
    x = 0.1,
    width = 0.3,
  ) => ({
    label,
    order,
    confidence: 0.99,
    bounds: { x, y, width, height: 0.02 },
  });
  const read = (regions: ReturnType<typeof region>[], texts: string[]) =>
    readingRegions(
      regions,
      regions.map(({ bounds }, i) => ({ bounds, text: texts[i] })),
    );

  it.each(["above", "below"])(
    "keeps prose between tables with the caption %s",
    (side) => {
      const y = (value: number) => (side === "above" ? value : 0.4 - value);
      const regions = [
        region("figure_title", 1, y(0.1)),
        region("table", 2, y(0.13)),
        region("text", 3, y(0.17)),
        region("table", 4, y(0.2)),
      ];
      const texts = ["Table 1: Results", "A", "Some other prose", "B"];
      const { blocks, unmatched } = read(regions, texts);
      expect(blocks.map((b) => b.text)).toEqual(
        side === "above" ? texts : [...texts].reverse(),
      );
      expect(blocks.find((b) => b.order === 2)?.members).toEqual([2]);
      expect(blocks.find((b) => b.order === 4)?.members).toBeUndefined();
      for (const r of regions)
        expect(blocks.find((b) => b.order === r.order)?.bounds).toEqual(
          r.bounds,
        );
      expect(unmatched).toBe("");
    },
  );

  it.each(["paragraph_title", "doc_title", "text"])(
    "respects an off-centre %s in the gap",
    (label) => {
      const { blocks } = read(
        [
          region("figure_title", 1, 0.1),
          region("table", 2, 0.13),
          region(label, 3, 0.16, 0.11, 0.08),
          region("table", 4, 0.19),
        ],
        ["Table 1: Results", "A", "Heading", "B"],
      );
      expect(blocks.map((b) => b.text)).toEqual([
        "Table 1: Results",
        "A",
        "Heading",
        "B",
      ]);
    },
  );

  it("chooses the nearest table caption by the gap on either side", () => {
    const { blocks } = read(
      [
        region("figure_title", 1, 0.1),
        region("table", 2, 0.13),
        region("table", 3, 0.16),
        region("figure_title", 4, 0.23),
      ],
      ["Table 1: Results", "A", "B", "Table 2: Results"],
    );
    expect(
      blocks.filter((b) => b.label === "table").map((b) => b.members),
    ).toEqual([[2, 3]]);
  });

  it("keeps figures below a numbered figure caption separate", () => {
    const { blocks } = read(
      [region("figure_title", 1, 0.1), region("chart", 2, 0.13)],
      ["Fig. 1: Results", "A"],
    );
    expect(blocks[1].members).toBeUndefined();
  });

  it("keeps prose between side-by-side panels even when both can reach a wide caption", () => {
    const { blocks, unmatched } = read(
      [
        region("image", 1, 0.1, 0.1, 0.25),
        region("text", 2, 0.1, 0.4, 0.2),
        region("chart", 3, 0.1, 0.65, 0.25),
        region("figure_title", 4, 0.13, 0.1, 0.8),
      ],
      ["A", "Middle", "B", "Fig. 1: Results"],
    );
    expect(blocks.map((b) => b.text)).toEqual([
      "A",
      "Middle",
      "B",
      "Fig. 1: Results",
    ]);
    expect(unmatched).toBe("");
  });

  it("ignores prose in a different column and reassigns loose text only inside the merged crop", () => {
    const regions = [
      region("figure_title", 1, 0.1),
      region("table", 2, 0.13),
      region("text", 3, 0.16, 0.6),
      region("table", 4, 0.19),
    ];
    const spans = regions.map(({ bounds }, i) => ({
      bounds,
      text: ["Table 1: Results", "A", "Prose", "B"][i],
    }));
    const { blocks, unmatched } = readingRegions(regions, [
      ...spans,
      { text: "Cell", bounds: region("text", 5, 0.16).bounds },
      { text: "Outside", bounds: region("text", 6, 0.6).bounds },
    ]);
    expect(blocks.map((b) => b.text)).toEqual([
      "Table 1: Results",
      "A Cell B",
      "Prose",
    ]);
    expect(blocks[1].members).toEqual([2, 4]);
    expect(unmatched).toBe("Outside");
  });

  it("does not join a bare table label to a title across a heading", () => {
    const heading = region("paragraph_title", 2, 0.121);
    heading.bounds.height = 0.009;
    const { blocks, unmatched } = read(
      [
        region("figure_title", 1, 0.1),
        heading,
        region("figure_title", 3, 0.134),
      ],
      ["Table 1", "Section", "Results"],
    );
    expect(blocks.map((b) => b.text)).toEqual(["Section", "Results"]);
    expect(unmatched).toBe("");
  });
});

it("keeps subscripts after their character instead of the line end", () => {
  const regions = rectangles([22, 0.9, 0, 0, 100, 100, 0], 100, 100);
  const span = (text: string, x: number, y: number, height = 0.02) => ({
    text,
    bounds: { x, y, width: 0.04, height },
  });
  const result = assignText(regions, [
    span("keys of dimension d", 0.1, 0.1),
    span("k", 0.3, 0.11, 0.014),
    span(", and values of dimension d", 0.32, 0.1),
    span("v", 0.6, 0.11, 0.014),
    span(".", 0.62, 0.1),
    span("We compute the dot products", 0.1, 0.13),
  ]);
  expect(result.texts[0]).toBe(
    "keys of dimension d k , and values of dimension d v . We compute the dot products",
  );
});

it("keeps each detected contents row and its page number in a separate reading block", () => {
  const regions = rectangles(
    [4, 0.9, 10, 10, 90, 50, 0, 22, 0.9, 10, 52, 90, 90, 1],
    100,
    100,
  );
  const span = (text: string, x: number, y: number, width: number) => ({
    text,
    bounds: { x, y, width, height: 0.02 },
  });
  const { blocks } = readingRegions(regions, [
    span("12", 0.85, 0.22, 0.02),
    span("System calls", 0.14, 0.22, 0.2),
    span("Introduction", 0.1, 0.14, 0.2),
    span("iv", 0.85, 0.14, 0.02),
    span("Ordinary prose", 0.1, 0.56, 0.3),
    span("still wraps.", 0.1, 0.59, 0.2),
  ]);
  expect(blocks.map((b) => b.text)).toEqual([
    "Introduction iv",
    "System calls 12",
    "Ordinary prose still wraps.",
  ]);
  expect(blocks[0].bounds.y + blocks[0].bounds.height).toBeLessThan(
    blocks[1].bounds.y,
  );
});

describe("equation numbers", () => {
  const region = (
    label: string,
    order: number,
    x: number,
    y: number,
    width: number,
    height: number,
  ) => ({ label, confidence: 0.9, order, bounds: { x, y, width, height } });
  const span = (text: string, x: number, y: number, width: number) => ({
    text,
    bounds: { x, y, width, height: 0.012 },
  });
  const prose = "The equilibrium equations that correspond to the loads are";

  it("does not expand a formula crop across an intervening heading", () => {
    const regions = [
      region("display_formula", 0, 0.1, 0.3, 0.35, 0.04),
      region("paragraph_title", 1, 0.5, 0.302, 0.2, 0.012),
      region("formula_number", 2, 0.82, 0.32, 0.06, 0.014),
    ];
    const { blocks } = readingRegions(regions, [
      span("Heading", 0.5, 0.302, 0.2),
      span("(7.2)", 0.82, 0.321, 0.06),
    ]);
    expect(blocks.map((b) => b.text)).toEqual(["", "Heading", "(7.2)"]);
    expect(blocks[0].bounds).toEqual(regions[0].bounds);
  });

  it("joins a distant same-row number, even garbled, to each formula line", () => {
    const { blocks, unmatched } = readingRegions(
      [
        region("text", 0, 0.1, 0.2, 0.8, 0.04),
        region("display_formula", 1, 0.1, 0.3, 0.35, 0.014),
        region("display_formula", 2, 0.1, 0.32, 0.4, 0.014),
        region("text", 3, 0.82, 0.3, 0.06, 0.014),
      ],
      [
        span(prose, 0.1, 0.2, 0.8),
        span("\uE001\uE002\uE003", 0.82, 0.301, 0.06),
        span("(7.2)", 0.82, 0.321, 0.06),
      ],
    );
    expect(blocks.map((b) => b.label)).toEqual([
      "text",
      "display_formula",
      "display_formula",
    ]);
    expect(blocks[1].bounds.x + blocks[1].bounds.width).toBeCloseTo(0.88);
    expect(blocks[1].bounds.height).toBeCloseTo(0.014);
    expect(blocks[2].bounds.x + blocks[2].bounds.width).toBeCloseTo(0.88);
    expect(unmatched).toBe("");
  });

  it("extends a long formula down to its number wrapped onto the next line", () => {
    const { blocks } = readingRegions(
      [
        region("text", 0, 0.1, 0.2, 0.8, 0.04),
        region("display_formula", 1, 0.12, 0.3, 0.78, 0.05),
        region("paragraph_title", 2, 0.1, 0.42, 0.2, 0.015),
      ],
      [
        span(prose, 0.1, 0.2, 0.8),
        span("(B5)", 0.85, 0.355, 0.05),
        span("Appendix C", 0.1, 0.42, 0.2),
      ],
    );
    expect(blocks).toHaveLength(3);
    expect(blocks[1].bounds.y + blocks[1].bounds.height).toBeCloseTo(0.367);
    expect(blocks[2].text).toBe("Appendix C");
  });

  it("keeps a connective below a formula as prose", () => {
    const { blocks } = readingRegions(
      [
        region("text", 0, 0.1, 0.2, 0.8, 0.04),
        region("display_formula", 1, 0.3, 0.3, 0.4, 0.014),
        region("text", 2, 0.1, 0.318, 0.04, 0.012),
        region("display_formula", 3, 0.3, 0.336, 0.4, 0.014),
      ],
      [span(prose, 0.1, 0.2, 0.8), span("and", 0.1, 0.318, 0.04)],
    );
    expect(blocks.map((b) => b.label)).toEqual([
      "text",
      "display_formula",
      "text",
      "display_formula",
    ]);
    expect(blocks[1].bounds.height).toBeCloseTo(0.014);
  });

  it("does not reach into the other column of a two-column page", () => {
    const { blocks } = readingRegions(
      [
        region("text", 0, 0.08, 0.2, 0.4, 0.06),
        region("text", 1, 0.52, 0.2, 0.4, 0.08),
        region("display_formula", 2, 0.12, 0.3, 0.3, 0.014),
        region("text", 3, 0.52, 0.3, 0.05, 0.012),
        region("display_formula", 4, 0.12, 0.34, 0.34, 0.03),
        region("text", 5, 0.52, 0.32, 0.4, 0.1),
      ],
      [
        span(prose, 0.08, 0.2, 0.4),
        span(prose, 0.52, 0.2, 0.4),
        span("where", 0.52, 0.3, 0.05),
        span(prose, 0.52, 0.33, 0.4),
      ],
    );
    expect(blocks.filter((b) => b.label === "text")).toHaveLength(4);
    for (const b of blocks.filter((b) => b.label === "display_formula"))
      expect(b.bounds.x + b.bounds.width).toBeLessThan(0.5);
  });

  // Page 12 of a two-column iFEM paper: (C4) wraps below the right formula,
  // level with a formula in the left column.
  it("gives a wrapped number to the formula above it, not the other column", () => {
    const { blocks } = readingRegions(
      [
        region("display_formula", 0, 0.0701, 0.5086, 0.423, 0.0678),
        region("text", 1, 0.0656, 0.5786, 0.4304, 0.0548),
        region("display_formula", 2, 0.5208, 0.428, 0.3657, 0.1299),
        region("formula_number", 3, 0.9165, 0.5576, 0.0284, 0.0137),
        region("display_formula", 4, 0.517, 0.5845, 0.4281, 0.1277),
      ],
      [
        span(prose, 0.0656, 0.5786, 0.4304),
        span("ðC4Þ", 0.9165, 0.5576, 0.0284),
      ],
    );
    expect(blocks.map((b) => b.label)).not.toContain("formula_number");
    expect(blocks[0].bounds.width).toBeCloseTo(0.423);
    const right = blocks.find((b) => b.bounds.x === 0.5208)!;
    expect(right.bounds.y + right.bounds.height).toBeCloseTo(0.5713);
  });

  it("joins a number the formula box already covers", () => {
    const { blocks } = readingRegions(
      [
        region("display_formula", 0, 0.048, 0.381, 0.426, 0.088),
        region("formula_number", 1, 0.45, 0.415, 0.026, 0.013),
      ],
      [span("Þ", 0.45, 0.415, 0.026)],
    );
    expect(blocks).toHaveLength(1);
    expect(blocks[0].bounds.x + blocks[0].bounds.width).toBeCloseTo(0.476);
  });

  // Page 3: a short formula with its number sits under a column-wide formula.
  it("still joins a same-row number under a wider formula of the same column", () => {
    const { blocks } = readingRegions(
      [
        region("display_formula", 0, 0.5018, 0.6807, 0.425, 0.0282),
        region("display_formula", 1, 0.503, 0.7153, 0.1005, 0.0148),
        region("formula_number", 2, 0.9002, 0.7166, 0.0286, 0.013),
      ],
      [span("ð10Þ", 0.9002, 0.7166, 0.0286)],
    );
    expect(blocks).toHaveLength(2);
    expect(blocks[1].bounds.x + blocks[1].bounds.width).toBeCloseTo(0.9288);
  });
});
describe("overlaid math accents", () => {
  const span = (
    text: string,
    x: number,
    y = 0.5,
    width = 0.01,
    height = 0.02,
  ) => ({ text, bounds: { x, y, width, height } });
  const block = (...spans: TextSpan[]) =>
    readingRegions(rectangles([22, 0.9, 0, 0, 100, 100, 0], 100, 100), spans)
      .blocks[0];

  it.each([0.198, 0.202])(
    "attaches the script to the base under a tilde at x=%s",
    (x) => {
      const accent = span("˜", x, 0.495);
      const base = span("b", 0.2);
      const sub = span("⊥", 0.21, 0.507, 0.01, 0.014);
      for (const pair of [
        [accent, base],
        [base, accent],
      ]) {
        expect(block(...pair, sub)).toMatchObject({
          text: pair.map((s) => s.text).join(" ") + " ⊥",
          mathText: "b\u0303_{⊥}",
        });
      }
    },
  );

  it.each([
    ["˜", "b", "\u0303"],
    ["∼", "b", "\u0303"],
    ["ˉ", "v", "\u0304"],
    ["‾", "v", "\u0304"],
    ["ˊ", "x", "\u0301"],
    ["ˋ", "x", "\u0300"],
    ["˘", "x", "\u0306"],
    ["˚", "x", "\u030a"],
    ["°", "x", "\u030a"],
    ["←", "v", "\u20d6"],
    ["↔", "v", "\u20e1"],
    ["⇀", "v", "\u20d1"],
    ["↼", "v", "\u20d0"],
    ["ˆ", "x", "\u0302"],
    ["¯", "v", "\u0304"],
    ["˙", "x", "\u0307"],
    ["¨", "x", "\u0308"],
    ["´", "a", "\u0301"],
    ["`", "u", "\u0300"],
    ["ˇ", "a", "\u030c"],
    ["→", "v", "\u20d7"],
    ["~", "b", "\u0303"],
    ["^", "x", "\u0302"],
  ])("keeps small %s out of the preceding row", (glyph, letter, mark) => {
    const result = block(
      span("previous", 0.16, 0.477, 0.08),
      span(glyph, 0.2, 0.493, 0.01, 0.008),
      span(letter, 0.2),
    );
    expect(result.mathText).toBe("previous " + letter + mark);
  });

  it("keeps detached combining glyphs even with zero advance", () => {
    for (const [first, last] of [
      [0x0300, 0x036f],
      [0x20d0, 0x20ff],
    ]) {
      for (let code = first; code <= last; code++) {
        const mark = String.fromCharCode(code);
        const base = span("b", 0.2);
        const accent = span(mark, 0.205, 0.495, 0);
        expect(block(accent, base)).toMatchObject({
          text: mark + " b",
          mathText: "b" + mark,
        });
        expect(block(base, accent)).toMatchObject({
          text: "b " + mark,
          mathText: "b" + mark,
        });
      }
    }
  });

  it("indexes proportional character cells by code point inside a span", () => {
    expect(
      block(
        span("of 𝑏v", 0.2, 0.5, 0.05),
        span("˜", 0.23, 0.495),
        span("¯", 0.24, 0.495),
      ).mathText,
    ).toBe("of 𝑏\u0303v\u0304");
  });

  it("preserves baseline operators, superscripts and citations", () => {
    const result = block(
      span("∼", 0.1),
      span("10 mm", 0.12),
      span("a", 0.2),
      span("~", 0.22),
      span("b", 0.24),
      span("a", 0.3),
      span("→", 0.32),
      span("b", 0.34),
      span("x", 0.4),
      span("2", 0.41, 0.495, 0.008, 0.014),
      span("analysis.", 0.5),
      span("13", 0.51, 0.495, 0.008, 0.014),
    );
    expect(result.mathText).toBe("∼ 10 mm a ~ b a → b x^{2} analysis.^{13}");
  });

  it("requires horizontal support and a raised baseline even with different ascents", () => {
    expect(block(span("90", 0.2), span("°", 0.21, 0.495)).text).toBe("90 °");
    expect(
      block(span("90", 0.2), span("°", 0.205, 0.495)).mathText,
    ).toBeUndefined();
    const letter = { ...span("a", 0.2), baseline: 0.515 };
    expect(
      block(letter, { ...span("~", 0.201, 0.495), baseline: 0.515 }).mathText,
    ).toBeUndefined();
    expect(block(letter, span("→", 0.211, 0.495)).mathText).toBeUndefined();
    expect(block(letter, span("~", 0.201, 0.476)).mathText).toBeUndefined();
  });
});

it("marks inline scripts for the model while block text keeps the layer order", () => {
  const line = (
    text: string,
    x: number,
    width: number,
    y = 0.5,
    height = 0.02,
  ) => ({ text, bounds: { x, y, width, height } });
  const { blocks } = readingRegions(
    [
      {
        label: "text",
        confidence: 1,
        order: 0,
        bounds: { x: 0, y: 0.4, width: 1, height: 0.2 },
      },
    ],
    [
      line("where", 0.1, 0.05),
      line("L", 0.16, 0.01),
      line("(1)", 0.171, 0.012, 0.495, 0.014),
      line("i", 0.171, 0.004, 0.512, 0.014),
      // One math-font item holds both brackets around the next item.
      { ...line("( )", 0.185, 0.03), math: true },
      line("ξ", 0.19, 0.01),
      line("e", 0.22, 0.01),
      // PDF.js merged subscripts with the following prose.
      line("4 both", 0.231, 0.04, 0.512, 0.014),
      line("e", 0.28, 0.01),
      line("5;", 0.291, 0.008, 0.512, 0.014),
      // A leading comma is part of the script (derivative w,x).
      line("w", 0.31, 0.01),
      line(",x", 0.321, 0.008, 0.512, 0.014),
    ],
  );
  expect(blocks[0].text).toBe("where L (1) i ( ξ ) e 4 both e 5; w ,x");
  expect(blocks[0].mathText).toBe(
    "where L^{(1)}_{i} ( ξ ) e_{4} both e_{5} ; w_{,x}",
  );
});
it("marks scripts in content blocks, which are split per line", () => {
  const line = (
    text: string,
    x: number,
    width: number,
    y: number,
    height = 0.02,
  ) => ({ text, bounds: { x, y, width, height } });
  const { blocks } = readingRegions(
    [
      {
        label: "content",
        confidence: 1,
        order: 0,
        bounds: { x: 0, y: 0.3, width: 1, height: 0.3 },
      },
    ],
    [
      line("the time interval is", 0.1, 0.2, 0.5),
      line("t)", 0.31, 0.02, 0.5),
      line("Δ", 0.33, 0.01, 0.5),
      // Marker span of the Δ, offset to prove the estimate does not matter.
      line("Δ", 0.331, 0.01, 0.5),
      line("and", 0.35, 0.03, 0.5),
      line("k", 0.39, 0.01, 0.5),
      line("2", 0.401, 0.005, 0.495, 0.014),
      line("is the order", 0.42, 0.1, 0.5),
      line("next line", 0.1, 0.1, 0.56),
    ],
  );
  expect(blocks.map((b) => b.text)).toEqual([
    "the time interval is t) Δ Δ and k 2 is the order",
    "next line",
  ]);
  expect(blocks[0].mathText).toBe(
    "the time interval is t) Δ Δ and k^{2} is the order",
  );
  expect(blocks[1].mathText).toBeUndefined();
});
describe("reference lists", () => {
  const line = (text: string, x: number, y: number) => ({
    text,
    bounds: { x, y, width: 0.3, height: 0.02 },
  });
  const references = (spans: ReturnType<typeof line>[]) =>
    readingRegions(
      [
        {
          label: "reference_content",
          confidence: 1,
          order: 0,
          bounds: { x: 0, y: 0, width: 1, height: 1 },
        },
      ],
      spans,
    ).blocks;

  it("splits a numbered bibliography into one block per entry", () => {
    const blocks = references([
      line("pp. 11181–11195.", 0.13, 0.05),
      line("[22] Y. Zhang, Making large", 0.1, 0.1),
      line("models, 2024.", 0.13, 0.13),
      line("[23] R. Yang, GS-KGC:", 0.1, 0.16),
      line("117. Information Fusion.", 0.13, 0.19),
      line("[24] W. Guo, ReaLM.", 0.1, 0.22),
    ]);
    expect(blocks.map((b) => b.text)).toEqual([
      "pp. 11181–11195.",
      "[22] Y. Zhang, Making large models, 2024.",
      "[23] R. Yang, GS-KGC: 117. Information Fusion.",
      "[24] W. Guo, ReaLM.",
    ]);
    const { x, y, width, height } = blocks[1].bounds;
    expect([x, y, width, height].map((n) => +n.toFixed(6))).toEqual([
      0.1, 0.1, 0.33, 0.05,
    ]);
  });

  it("splits an author–year list at its hanging indents", () => {
    const blocks = references([
      line("Chen, L. FrugalGPT: How to", 0.1, 0.1),
      line("reduce cost. 2024.", 0.12, 0.13),
      line("Ding, D. Hybrid LLM: routing.", 0.1, 0.16),
      line("ICLR, 2024.", 0.12, 0.19),
    ]);
    expect(blocks.map((b) => b.text)).toEqual([
      "Chen, L. FrugalGPT: How to reduce cost. 2024.",
      "Ding, D. Hybrid LLM: routing. ICLR, 2024.",
    ]);
  });

  it("keeps a region without entry structure whole", () => {
    const blocks = references([
      line("Chen, L. FrugalGPT: How to", 0.1, 0.1),
      line("reduce cost. 2024. Ding, D.", 0.1, 0.13),
      line("Hybrid LLM: routing. ICLR,", 0.1, 0.16),
      line("2024.", 0.12, 0.19),
    ]);
    expect(blocks.map((b) => b.text)).toEqual([
      "Chen, L. FrugalGPT: How to reduce cost. 2024. Ding, D. Hybrid LLM: routing. ICLR, 2024.",
    ]);
  });

  it("keeps right-aligned labels such as [9] above [10] as entries", () => {
    const blocks = references([
      line("[9] A. First, wrapped", 0.105, 0.1),
      line("onto a second line.", 0.14, 0.13),
      line("[10] B. Second, wrapped", 0.1, 0.16),
      line("onto a second line.", 0.14, 0.19),
      line("[11] C. Third.", 0.1, 0.22),
    ]);
    expect(blocks.map((b) => b.text)).toEqual([
      "[9] A. First, wrapped onto a second line.",
      "[10] B. Second, wrapped onto a second line.",
      "[11] C. Third.",
    ]);
  });

  it("reads the model's entry boxes in place, with the lines they missed", () => {
    const box = (
      label: string,
      order: number,
      y: number,
      height: number,
      width = 0.35,
    ) => ({
      label,
      confidence: 1,
      order,
      bounds: { x: 0.1, y, width, height },
    });
    const { blocks } = readingRegions(
      [
        box("reference", 0, 0.1, 0.2, 0.4),
        // Reading order swaps the first two entries; [3] has no box.
        box("reference_content", 2, 0.1, 0.05),
        box("reference_content", 1, 0.15, 0.05),
        box("reference_content", 3, 0.25, 0.05),
      ],
      [
        line("[1] Alpha.", 0.1, 0.11),
        // A period inside the outer box, past its entry box's right edge.
        {
          text: ".",
          bounds: { x: 0.46, y: 0.11, width: 0.01, height: 0.02 },
        },
        line("[2] Beta.", 0.1, 0.16),
        line("[3] Gamma.", 0.1, 0.21),
        line("[4] Delta.", 0.1, 0.26),
      ],
    );
    // The outer box is not a block; its leftover line is an entry.
    expect(blocks.map((b) => [b.label, b.text])).toEqual([
      ["reference_content", "[1] Alpha. ."],
      ["reference_content", "[2] Beta."],
      ["reference_content", "[3] Gamma."],
      ["reference_content", "[4] Delta."],
    ]);
  });
});

describe("subfigure labels and bare captions", () => {
  it("does not promote a weak captionless V4 panel by absorbing a label", () => {
    const regions = rectangles(
      [14, 0.4, 10, 10, 60, 40, 1, 7, 0.9, 12, 9, 14, 11, 0],
      100,
      100,
    );
    const { blocks } = readingRegions(regions, [
      { text: "A", bounds: { x: 0.12, y: 0.09, width: 0.02, height: 0.02 } },
    ]);
    expect(blocks.map((b) => [b.label, b.text])).toEqual([
      ["figure_title", "A"],
    ]);
  });

  it("drops bare chapter-numbered captions without losing other unassigned text", () => {
    const regions = rectangles([7, 0.9, 10, 30, 25, 32, 0], 100, 100);
    const label = {
      text: "Fig. 6.5.",
      bounds: { x: 0.11, y: 0.3, width: 0.1, height: 0.02 },
    };
    const loose = {
      text: "∂Ω",
      bounds: { x: 0.15, y: 0.5, width: 0.02, height: 0.02 },
    };

    expect(readingRegions(regions, [label, loose])).toEqual({
      blocks: [],
      unmatched: "∂Ω",
    });
  });

  it("absorbs panel letters inside or straddling a captionless figure and expands its bounds", () => {
    const regions = rectangles(
      [
        // Full-page chart with no same-page caption ("legend on next page").
        3, 0.5, 15, 13.6, 86, 89, 0,
        // Panel A straddling top edge (~50% overlap), B and C inside.
        7, 0.61, 16, 13.0, 17.7, 14.4, 1, 7, 0.58, 31, 13.7, 32.5, 15.0, 2, 7,
        0.59, 54, 13.7, 55.6, 15.1, 3,
      ],
      100,
      100,
    );
    const { blocks } = readingRegions(regions, [
      {
        text: "A",
        bounds: { x: 0.161, y: 0.131, width: 0.014, height: 0.012 },
      },
      {
        text: "B",
        bounds: { x: 0.311, y: 0.138, width: 0.013, height: 0.011 },
      },
      {
        text: "C",
        bounds: { x: 0.541, y: 0.138, width: 0.014, height: 0.012 },
      },
    ]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.label).toBe("chart");
    expect(blocks[0]?.bounds.y).toBeCloseTo(0.13);
  });

  it("absorbs subfigure captions sitting just above the main caption instead of treating them as continuations", () => {
    const regions = rectangles(
      [
        3, 0.94, 10, 10.8, 88.8, 37.3, 0, 7, 0.82, 14, 38.5, 26.7, 39.7, 1, 7,
        0.84, 34, 38.5, 46.1, 39.7, 2, 7, 0.92, 8.4, 40.2, 91.6, 43.2, 3,
      ],
      100,
      100,
    );
    const { blocks } = readingRegions(regions, [
      {
        text: "(d) Nat. lang. inference",
        bounds: { x: 0.141, y: 0.386, width: 0.124, height: 0.01 },
      },
      {
        text: "(e) Sentiment analysis",
        bounds: { x: 0.341, y: 0.386, width: 0.118, height: 0.01 },
      },
      {
        text: "Figure 2: ASV of different attacks.",
        bounds: { x: 0.085, y: 0.404, width: 0.8, height: 0.024 },
      },
    ]);
    expect(blocks.map((b) => b.label)).toEqual(["chart", "figure_title"]);
    expect(blocks[1]?.text).toBe("Figure 2: ASV of different attacks.");
  });

  it("absorbs narrow single-line subfigure labels sitting directly above a figure", () => {
    const regions = rectangles(
      [
        7, 0.72, 26.6, 65.3, 28.8, 66.8, 0, 7, 0.69, 54.2, 65.3, 56.5, 66.8, 1,
        14, 0.9, 17, 67.3, 66.2, 84, 2, 7, 0.88, 11.4, 85.3, 72.1, 87.9, 3,
      ],
      100,
      100,
    );
    const { blocks } = readingRegions(regions, [
      {
        text: "(a)",
        bounds: { x: 0.267, y: 0.654, width: 0.02, height: 0.012 },
      },
      {
        text: "(b)",
        bounds: { x: 0.543, y: 0.654, width: 0.02, height: 0.012 },
      },
      {
        text: "Fig. 1. Setting for the test problem.",
        bounds: { x: 0.116, y: 0.855, width: 0.6, height: 0.02 },
      },
    ]);
    expect(blocks.map((b) => b.label)).toEqual(["image", "figure_title"]);
    expect(blocks[0]?.bounds.y).toBeCloseTo(0.653);
    expect(blocks[0]?.order).toBe(0);
    expect(blocks[0]?.members).toEqual([2, 0, 1]);
  });

  it("merges a two-line bare table label with its title line and drops a truly bare label", () => {
    const regions = rectangles(
      [
        // Two-line IEEE caption: "Table I" directly above its description.
        7, 0.74, 26.4, 10.0, 30.7, 11.1, 0, 7, 0.81, 11.7, 11.0, 45.2, 12.3, 1,
        21, 0.95, 8.4, 13.0, 47.9, 30.0, 2,
        // Truly bare "Table 2" with no title line below it.
        7, 0.6, 6.0, 50.0, 10.5, 51.2, 3, 3, 0.9, 6.0, 52.0, 93.0, 80.0, 4,
      ],
      100,
      100,
    );
    const { blocks } = readingRegions(regions, [
      {
        text: "Table I",
        bounds: { x: 0.265, y: 0.101, width: 0.04, height: 0.009 },
      },
      {
        text: "INITIAL AND TARGET CONFIGURATIONS",
        bounds: { x: 0.118, y: 0.111, width: 0.33, height: 0.01 },
      },
      {
        text: "Table 2",
        bounds: { x: 0.061, y: 0.501, width: 0.042, height: 0.01 },
      },
    ]);
    const titles = blocks.filter((b) => b.label === "figure_title");
    expect(titles).toHaveLength(1);
    expect(titles[0]?.text).toBe("Table I INITIAL AND TARGET CONFIGURATIONS");
  });

  it("keeps short Chinese captions and does not swallow a caption continuation inside a table", () => {
    const regions = rectangles(
      [
        14, 0.9, 10, 10, 50, 30, 0, 7, 0.84, 15, 31, 35, 32.5, 1, 7, 0.91, 8.5,
        50, 91.5, 53, 2, 21, 0.95, 11, 54, 88.8, 88, 3, 7, 0.91, 8.4, 70, 48.6,
        77, 4,
      ],
      100,
      100,
    );
    const { blocks } = readingRegions(regions, [
      {
        text: "图 1 结构框架图",
        bounds: { x: 0.16, y: 0.312, width: 0.18, height: 0.012 },
      },
      {
        text: "Table 5: Results of Combined Attack.",
        bounds: { x: 0.09, y: 0.505, width: 0.8, height: 0.02 },
      },
      {
        text: "averaged over the 7 injected tasks and 10 LLMs.",
        bounds: { x: 0.09, y: 0.71, width: 0.39, height: 0.05 },
      },
    ]);
    const titles = blocks
      .filter((b) => b.label === "figure_title")
      .map((b) => b.text);
    expect(titles).toEqual([
      "图 1 结构框架图",
      "Table 5: Results of Combined Attack.",
      "averaged over the 7 injected tasks and 10 LLMs.",
    ]);
  });
});
