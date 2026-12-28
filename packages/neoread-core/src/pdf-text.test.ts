import { expect, it } from "vitest";
import {
  isPDFDelimiterAssembly,
  pdfFontAscent,
  pdfFontVerticalMetrics,
} from "./pdf-text";

it.each([
  [0, 0, 0.8, 1],
  [0, -0.25, 0.8, 1],
  [-0.1, -0.5, 0.8, 1],
  [NaN, -2, 0.8, 1],
  [0.056, 0, 0.8, 1],
  [0.056, -1, 0.8, 1],
  [0.042, -0.6, 0.042, 0.642],
  [0.056, -0.438, 0.056, 0.494],
  [0.25, -0.5, 0.25, 1],
  [0.714, -0.2, 0.714, 1],
])(
  "resolves the em box for ascent %f and descent %f",
  (ascent, descent, top, height) => {
    const style = { ascent, descent };
    const metrics = pdfFontVerticalMetrics(style);
    expect(metrics.ascent).toBe(top);
    expect(metrics.heightFactor).toBeCloseTo(height, 8);
    expect(pdfFontAscent(style)).toBe(top);
  },
);

it("accepts a missing font or descent", () => {
  expect(pdfFontAscent()).toBe(0.8);
  expect(pdfFontAscent({ ascent: 0.714 })).toBe(0.714);
  expect(pdfFontAscent({ ascent: 0.056 })).toBe(0.8);
});

it("recognizes only runs of Adobe and Unicode construction pieces", () => {
  for (const [first, last] of [
    [0xf8e5, 0xf8fe],
    [0x239b, 0x23b3],
    [0x2320, 0x2321],
    [0x23b7, 0x23b7],
  ]) {
    for (let i = first; i <= last; i++)
      expect(isPDFDelimiterAssembly(String.fromCharCode(i))).toBe(true);
    for (const i of [first - 1, last + 1])
      expect(isPDFDelimiterAssembly(String.fromCharCode(i))).toBe(false);
  }
  expect(isPDFDelimiterAssembly(" \uf8f0 ⎮\t⎣ ")).toBe(true);
  for (const text of ["", "  ", "∫", "[ ]", "∼", "⎣ x", "x\uf8fb"])
    expect(isPDFDelimiterAssembly(text)).toBe(false);
});
