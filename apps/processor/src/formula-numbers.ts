import {
  horizontalOverlap,
  intersection,
  isPDFDelimiterAssembly,
  isProse,
  mergeBounds,
  relation,
  union,
  type Box,
} from "@neoread/core/pdf";
import type { Region, TextPartition, TextSpan } from "./layout-regions";
import { joinSpans, readingLines, spanText } from "./layout-text";

// Equation numbers are often missed by the layout model or extracted as garbled
// text. A short block that ends a formula's row, or sits alone on the line
// below at the right, joins the formula so its crop carries the number to the
// converter and the garbled text is not translated. Geometry only: no column
// detection and no reliance on the extracted characters.
const pageDecoration = [
  "header",
  "header_image",
  "footer",
  "footer_image",
  "number",
  "footnote",
  "vision_footnote",
  "aside_text",
  "seal",
];
interface NumberCandidate {
  label: string;
  region?: Region;
  bounds: Box;
  text: string;
}
const rowOverlap = (a: Box, b: Box) =>
  relation(a, b).dy <= -Math.min(a.height, b.height) * 0.5;

function numberCandidates(regions: Region[], assigned: TextPartition) {
  const items: NumberCandidate[] = [];
  regions.forEach((region, i) => {
    const { label, bounds } = region;
    if (pageDecoration.includes(label)) return;
    const text =
      label === "text" || label === "formula_number"
        ? joinSpans(assigned.groups[i])
        : "";
    items.push({ region, label, bounds, text });
  });
  const loose = assigned.unmatched.filter(
    (s) => !isPDFDelimiterAssembly(s.text),
  );
  for (const line of readingLines(loose)) {
    items.push({
      label: "text",
      bounds: union(line.map((s) => s.bounds)),
      text: spanText(line),
    });
  }
  return items;
}

function formulaGroups(items: NumberCandidate[], spans: TextSpan[]) {
  const formulas = items.filter((r) => r.label === "display_formula");
  // Paragraph lines start at the column edge; numbers are right-aligned.
  const paragraphEdges = items
    .filter((r) => r.label === "text" && r.text.length > 10)
    .map((r) => r.bounds.x);
  const numberLike = (c: NumberCandidate) => {
    if (c.label !== "text" && c.label !== "formula_number") return false;
    const compact = c.text.replace(/\s+/g, "");
    if (compact.length > 10 || (!compact && c.label !== "formula_number"))
      return false;
    return (
      c.bounds.width <= c.bounds.height * 5 &&
      !paragraphEdges.some((x) => Math.abs(x - c.bounds.x) < 0.005)
    );
  };
  const claimed = new Set<NumberCandidate>();
  const groups = new Map<NumberCandidate, NumberCandidate[]>();
  function crossesColumn(f: NumberCandidate, bounds: Box) {
    return formulas.some(
      (other) =>
        other !== f &&
        intersection(bounds, other.bounds) >
          intersection(f.bounds, other.bounds) + 1e-10,
    );
  }
  function claim(number: NumberCandidate, formula: NumberCandidate) {
    const crop = union([
      formula.bounds,
      ...(groups.get(formula) ?? []).map((n) => n.bounds),
      number.bounds,
    ]);
    if (crossesColumn(formula, crop)) return;
    claimed.add(number);
    groups.set(formula, [...(groups.get(formula) ?? []), number]);
  }
  // Same row first, so a number beside one line of a split formula is not
  // taken by the line above it: the nearest block to its left must be a formula.
  for (const c of items.filter(numberLike)) {
    const b = c.bounds;
    const inside = formulas
      .map((f) => ({ f, area: intersection(f.bounds, b) }))
      .filter((candidate) => candidate.area >= b.width * b.height * 0.5)
      .sort((a, z) => z.area - a.area);
    if (inside.length) {
      if (inside[0].area !== inside[1]?.area) claim(c, inside[0].f);
      continue;
    }
    const left = items
      .filter(
        (r) =>
          r !== c &&
          r.bounds.x + r.bounds.width <= b.x + 0.005 &&
          rowOverlap(r.bounds, b),
      )
      .sort(
        (a, z) => z.bounds.x + z.bounds.width - (a.bounds.x + a.bounds.width),
      )[0];
    if (left?.label !== "display_formula") continue;
    // A formula just above the number and wholly right of the left formula
    // puts that formula in the other column: the number wrapped instead.
    const leftEdge = left.bounds.x + left.bounds.width;
    if (
      formulas.some(
        (f) =>
          f.bounds.x >= leftEdge - 0.005 &&
          f.bounds.x < b.x + b.width &&
          f.bounds.y < b.y &&
          relation(f.bounds, b).below < b.height,
      )
    )
      continue;
    claim(c, left);
  }
  const heights = spans.map((s) => s.bounds.height).sort((a, b) => a - b);
  const line = heights[Math.floor(heights.length / 2)] ?? 0;
  // Rank possible owners for each wrapped number, independent of region
  // traversal order. A crop must stay within its own column.
  const wrapped = items.filter((c) => numberLike(c) && !claimed.has(c));
  const occupied = new Set<NumberCandidate>();
  for (const number of wrapped.sort((a, b) => a.bounds.y - b.bounds.y)) {
    const b = number.bounds,
      x = b.x + b.width / 2;
    const candidates = formulas
      .flatMap((f) => {
        const fb = f.bounds,
          gap = relation(fb, b).below;
        if (
          occupied.has(f) ||
          gap < -line * 0.3 ||
          gap > line * 1.5 ||
          x <= fb.x + fb.width / 2 ||
          crossesColumn(f, union([fb, b]))
        )
          return [];
        if (
          items.some((r) => {
            if (r === number || r === f) return false;
            const dy = relation(fb, r.bounds).below;
            if (
              !numberLike(r) &&
              dy >= -line * 0.3 &&
              dy <= line * 1.5 &&
              horizontalOverlap(r.bounds, fb) > 0
            )
              return true;
            const end = r.bounds.x + r.bounds.width;
            return end > fb.x && end <= b.x + 0.005 && rowOverlap(r.bounds, b);
          })
        )
          return [];
        return [
          { f, distance: Math.hypot(Math.max(0, x - fb.x - fb.width), gap) },
        ];
      })
      .sort((a, b) => a.distance - b.distance);
    const best = candidates[0];
    if (best && best.distance !== candidates[1]?.distance) {
      claim(number, best.f);
      if (claimed.has(number)) occupied.add(best.f);
    }
  }
  const separators = items.filter(
    (r) => isProse(r.label) || r.label === "figure_title",
  );
  return [...groups].flatMap(([formula, members]) => {
    const bounds = mergeBounds([formula, ...members], separators);
    return bounds && formula.region && !crossesColumn(formula, bounds)
      ? [{ formula: formula.region, members, bounds }]
      : [];
  });
}

export function attachFormulaNumbers(
  regions: Region[],
  assigned: TextPartition,
  spans: TextSpan[],
) {
  if (!regions.some((r) => r.label === "display_formula")) return regions;
  const groups = formulaGroups(numberCandidates(regions, assigned), spans);
  if (!groups.length) return regions;
  const grown = new Map(groups.map((g) => [g.formula, g.bounds]));
  const absorbed = new Set(
    groups.flatMap((g) => g.members.map((n) => n.region)),
  );
  return regions
    .filter((r) => !absorbed.has(r))
    .map((r) => {
      const bounds = grown.get(r);
      return bounds ? { ...r, bounds } : r;
    });
}
