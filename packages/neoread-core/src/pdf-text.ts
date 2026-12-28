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

// Some embedded PDF fonts report zero metrics. Zero is not a usable ascent.
export function pdfFontAscent(style?: { ascent?: number; descent?: number }) {
  const ascent = style?.ascent,
    descent = style?.descent;
  if (typeof ascent === "number" && Number.isFinite(ascent) && ascent > 0)
    return ascent;
  if (
    typeof descent === "number" &&
    Number.isFinite(descent) &&
    descent < 0 &&
    descent > -1
  )
    return 1 + descent;
  return 0.8;
}
