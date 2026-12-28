import { isPDFDelimiterAssembly } from "@neoread/core/pdf";
import { attachFormulaNumbers } from "./formula-numbers";
import { groupFigures } from "./layout-figures";
import {
  bibliographies,
  partitionText,
  type Region,
  type TextSpan,
} from "./layout-regions";
import {
  cleanTextSpans,
  fixedText,
  readingBlocks,
  readingLines,
} from "./layout-text";

export { intersection, type Box } from "@neoread/core/pdf";
export {
  decodeRegions,
  defaultPanelConfidence,
  isAsset,
  labels,
  type Region,
  type ReadingRegion,
  type TextSpan,
} from "./layout-regions";

export function assignText(regions: Region[], spans: TextSpan[]) {
  const { fields, unmatched } = fixedText(regions, spans);
  return { texts: fields.map((f) => f.text), unmatched };
}

// Require two self-contained expressions on a common row. Project every
// span onto x so even a single spanning glyph closes the candidate gutter.
function splitFormula(region: Region, group: TextSpan[]): Region[] {
  const b = region.bounds;
  if (
    region.label !== "display_formula" ||
    b.width < 0.4 ||
    group.length < 2 ||
    group.some((s) => isPDFDelimiterAssembly(s.text))
  )
    return [region];
  const sorted = [...group].sort((a, b) => a.bounds.x - b.bounds.x);
  let end = b.x,
    gap = 0,
    cut = 0,
    middle = 0;
  sorted.forEach(({ bounds: r }, i) => {
    if (i && r.x - end > gap) {
      gap = r.x - end;
      middle = end + gap / 2;
      cut = i;
    }
    end = Math.max(end, r.x + r.width);
  });
  if (gap < Math.max(b.width * 0.16, b.height * 2)) return [region];
  // A relation alone can introduce a condition. Only matching consecutive
  // exercise labels give positive evidence of independent work.
  const sides = [sorted.slice(0, cut), sorted.slice(cut)];
  const exercises = sides.map((side) => {
    const lines = readingLines(side);
    if (lines.length !== 1) return;
    const text = lines[0]
      .map((s) => s.text)
      .join("")
      .trim();
    const match = /^(\()?(\d{1,4})([.)])\s*(.+)$/u.exec(text);
    if (!match || (match[1] && match[3] !== ")") || /[{}⎛-⎭]/u.test(text))
      return;
    const body = match[4];
    if (!/[=<>≤≥≈+\-−×÷∫∑^]/u.test(body) || /[=<>+×÷−-]$/u.test(body)) return;
    const stack: string[] = [];
    for (const ch of body) {
      if (ch === "(" || ch === "[") stack.push(ch);
      if (
        (ch === ")" && stack.pop() !== "(") ||
        (ch === "]" && stack.pop() !== "[")
      )
        return;
    }
    if (stack.length) return;
    const main = side.reduce((a, c) =>
      a.bounds.height >= c.bounds.height ? a : c,
    );
    const width =
      Math.max(...side.map((s) => s.bounds.x + s.bounds.width)) -
      side[0].bounds.x;
    if (width < b.width * 0.15) return;
    return {
      main,
      style: (match[1] ?? "") + match[3],
      index: Number(match[2]),
    };
  });
  const [left, right] = exercises;
  if (
    !left ||
    !right ||
    left.style !== right.style ||
    left.index + 1 !== right.index
  )
    return [region];
  const a = left.main.bounds,
    c = right.main.bounds;
  const overlap = Math.min(a.y + a.height, c.y + c.height) - Math.max(a.y, c.y);
  if (
    overlap < 0.6 * Math.min(a.height, c.height) ||
    readingLines([left.main, right.main]).length !== 1
  )
    return [region];
  return [
    { ...region, bounds: { ...b, width: middle - b.x } },
    { ...region, bounds: { ...b, x: middle, width: b.x + b.width - middle } },
  ];
}

export function readingRegions(raw: Region[], input: TextSpan[]) {
  // Inline symbols belong to their paragraph. The first assignment identifies
  // captions and keeps deliberately discarded labels separate from loose text.
  const regions = raw.filter((r) => r.label !== "inline_formula");
  const rawSpans = cleanTextSpans(input);
  const initial = partitionText(regions, rawSpans);
  const { entries: ordered, discarded } = groupFigures(regions, initial.groups);
  const spans = discarded.size
    ? rawSpans.filter((s) => !discarded.has(s))
    : rawSpans;
  const grouped = ordered.map(
    ({ source: _source, text: _text, ...region }) => region,
  );

  // Reordering and singleton membership leave ownership unchanged. Only a
  // changed set of boxes warrants another overlap pass.
  const unchanged =
    ordered.length === regions.length &&
    ordered.every((r) => r.bounds === regions[r.source].bounds);
  const assigned = unchanged
    ? {
        groups: ordered.map((r) => initial.groups[r.source]),
        unmatched: initial.unmatched,
        nests: initial.nests.size ? bibliographies(grouped) : initial.nests,
      }
    : partitionText(grouped, spans);
  const split = grouped.flatMap((r, i) => splitFormula(r, assigned.groups[i]));
  const boxes = split.length === grouped.length ? grouped : split;
  const ownership = boxes === grouped ? assigned : partitionText(boxes, spans);
  const composed = attachFormulaNumbers(boxes, ownership, spans);
  return readingBlocks(
    composed,
    composed === boxes ? ownership : partitionText(composed, spans),
  );
}
