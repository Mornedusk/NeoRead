import { isPDFDelimiterAssembly } from "@neoread/core/pdf";
import {
  horizontalOverlap,
  intersection,
  mergeBounds,
  relation,
  union,
  type Box,
} from "./layout-geometry";
import {
  isProse,
  type Region,
  type TextSpan,
  type TextPartition,
} from "./layout-regions";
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
  function claim(number: NumberCandidate, formula: NumberCandidate) {
    claimed.add(number);
    groups.set(formula, [...(groups.get(formula) ?? []), number]);
  }
  // Same row first, so a number beside one line of a split formula is not
  // taken by the line above it: the nearest block to its left must be a formula.
  for (const c of items.filter(numberLike)) {
    const b = c.bounds;
    const inside = formulas.find(
      (f) => intersection(f.bounds, b) >= b.width * b.height * 0.5,
    );
    if (inside) {
      claim(c, inside);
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
  // Every formula looks below as well: a short condition such as (i = 1, 2)
  // on its row must not stop it finding a number wrapped onto the next line.
  for (const f of formulas) {
    const fb = f.bounds,
      centre = fb.x + fb.width / 2;
    const below = items.filter((c) => {
      const gap = relation(fb, c.bounds).below;
      return (
        c !== f && !claimed.has(c) && gap >= -line * 0.3 && gap <= line * 1.5
      );
    });
    // Another formula or prose directly below: the number is not wrapped.
    if (
      below.some((c) => !numberLike(c) && horizontalOverlap(c.bounds, fb) > 0)
    )
      continue;
    const number = below
      .filter(
        (c) =>
          numberLike(c) &&
          c.bounds.x + c.bounds.width / 2 > centre &&
          // Blocks left of a right-column number may be the other column.
          !items.some(
            (r) =>
              r !== c &&
              r !== f &&
              r.bounds.x + r.bounds.width > fb.x &&
              r.bounds.x + r.bounds.width <= c.bounds.x + 0.005 &&
              rowOverlap(r.bounds, c.bounds),
          ),
      )
      .sort((a, b) => a.bounds.y - b.bounds.y)[0];
    if (number) claim(number, f);
  }
  const separators = items.filter(
    (r) => isProse(r.label) || r.label === "figure_title",
  );
  return [...groups].flatMap(([formula, members]) => {
    const bounds = mergeBounds([formula, ...members], separators);
    return bounds && formula.region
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
