/** Spacing glyphs overlaid by PDF math fonts and their combining forms. */
export const pdfOverAccents = new Map([
  ["˜", "\u0303"],
  ["~", "\u0303"],
  ["∼", "\u0303"],
  ["ˆ", "\u0302"],
  ["^", "\u0302"],
  ["¯", "\u0304"],
  ["ˉ", "\u0304"],
  ["‾", "\u0304"],
  ["˙", "\u0307"],
  ["¨", "\u0308"],
  ["´", "\u0301"],
  ["ˊ", "\u0301"],
  ["`", "\u0300"],
  ["ˋ", "\u0300"],
  ["˘", "\u0306"],
  ["ˇ", "\u030c"],
  ["˚", "\u030a"],
  ["°", "\u030a"],
  ["→", "\u20d7"],
  ["←", "\u20d6"],
  ["↔", "\u20e1"],
  ["⇀", "\u20d1"],
  ["↼", "\u20d0"],
]);
// Some fonts already encode the separately positioned glyph as a combining
// mark. Preserve its code point in both Unicode combining diacritic blocks.
for (const [start, end] of [
  [0x0300, 0x036f],
  [0x20d0, 0x20ff],
]) {
  for (let code = start; code <= end; code++) {
    const mark = String.fromCharCode(code);
    pdfOverAccents.set(mark, mark);
  }
}

interface FontStyle {
  ascent?: number;
  descent?: number;
}

// Ordinary fonts use an em box. TeX extension glyphs hang from the origin:
// their small ascent is meaningful only with a matching downward extent.
export function pdfFontVerticalMetrics({
  ascent = 0,
  descent = 0,
}: FontStyle = {}) {
  if (Number.isFinite(ascent) && ascent > 0) {
    if (ascent >= 0.25) return { ascent, heightFactor: 1 };
    if (descent > -1 && descent < 0)
      return { ascent, heightFactor: ascent - descent };
  }
  return { ascent: 0.8, heightFactor: 1 };
}

export function pdfFontAscent(style?: FontStyle) {
  return pdfFontVerticalMetrics(style).ascent;
}

// Adobe Symbol construction glyphs and their Unicode technical equivalents.
export function isPDFDelimiterAssembly(text: string) {
  const trimmed = text.trim();
  return (
    !!trimmed &&
    /^[\uf8e5-\uf8fe\u239b-\u23b3\u2320-\u2321\u23b7\s]+$/u.test(trimmed)
  );
}
