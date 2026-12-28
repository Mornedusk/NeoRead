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
    // A visual line can span several columns. Preserve each contiguous
    // run so a pair of loose labels cannot become one page-wide box.
    let run: TextSpan[] = [];
    let end = -Infinity;
    const emit = () =>
      items.push({
        label: "text",
        bounds: union(run.map((s) => s.bounds)),
        text: spanText(run),
      });
    for (const span of line) {
      const b = span.bounds;
      if (
        run.length &&
        b.x - end > 2 * Math.max(b.height, run[run.length - 1].bounds.height)
      ) {
        emit();
        run = [];
        end = -Infinity;
      }
      run.push(span);
      end = Math.max(end, b.x + b.width);
    }
    if (run.length) emit();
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

  const groups = new Map<NumberCandidate, NumberCandidate[]>();
  function crossesColumn(f: NumberCandidate, bounds: Box) {
    return formulas.some(
      (other) =>
        other !== f &&
        intersection(bounds, other.bounds) >
          intersection(f.bounds, other.bounds) + 1e-10,
    );
  }
  const heights = spans.map((s) => s.bounds.height).sort((a, b) => a - b);
  const line = heights[Math.floor(heights.length / 2)] ?? 0;
  // Compare all eligible owners for each number. A lower formula in
  // the same column blocks wrapping from above, while a formula in the
  // neighbouring column cannot block or take a closer wrapped label.
  for (const number of items.filter(numberLike)) {
    const b = number.bounds,
      x = b.x + b.width / 2;
    const wrapDistance = 2 * Math.max(line, b.height);
    const candidates = formulas
      .flatMap((f) => {
        const fb = f.bounds,
          right = fb.x + fb.width;
        const gap = relation(fb, b).below;
        const covered = intersection(fb, b) / (b.width * b.height);
        // A same-row label cannot jump half a page or a neighbouring
        // column whose formula ends just above this line.
        const same = rowOverlap(fb, b) && right <= b.x + 0.005;
        const wrapped =
          gap >= -line * 0.3 && gap <= wrapDistance && x > fb.x + fb.width / 2;
        if (covered < 0.5 && !same && !wrapped) return [];
        if (
          b.x - right > 0.5 ||
          formulas.some(
            (other) =>
              other !== f &&
              other.bounds.x >= right &&
              other.bounds.x < x &&
              other.bounds.y <= b.y &&
              relation(other.bounds, b).below <= wrapDistance,
          )
        )
          return [];
        const crop = union([
          fb,
          ...(groups.get(f) ?? []).map((n) => n.bounds),
          b,
        ]);
        if (crossesColumn(f, crop)) return [];
        if (covered >= 0.5) return [{ f, distance: -covered }];
        if (
          items.some((r) => {
            if (r === number || r === f) return false;
            const end = r.bounds.x + r.bounds.width;
            if (
              rowOverlap(r.bounds, b) &&
              end <= b.x + 0.005 &&
              end > (same ? right : fb.x)
            )
              return true;
            if (same || numberLike(r)) return false;
            const dy = relation(fb, r.bounds).below;
            return (
              dy >= -line * 0.3 &&
              dy <= line * 1.5 &&
              horizontalOverlap(r.bounds, fb) > 0
            );
          })
        )
          return [];
        return [
          {
            f,
            distance: Math.hypot(
              Math.max(0, b.x - right),
              same ? 0 : Math.max(0, gap),
            ),
          },
        ];
      })
      .sort((a, b) => a.distance - b.distance);
    const best = candidates[0];
    if (best && best.distance !== candidates[1]?.distance)
      groups.set(best.f, [...(groups.get(best.f) ?? []), number]);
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
