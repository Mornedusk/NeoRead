import {
  horizontalOverlap,
  intersection,
  isPDFDelimiterAssembly,
  union,
  type Box,
} from "@neoread/core/pdf";
import {
  minimumConfidence,
  type Region,
  type TextSpan,
} from "./layout-regions";
import { illegalControl } from "./layout-text";

// Script-size cutoff matches readingLines. A tenth of an em separates
// baseline shifts from overprint jitter. A stack can extend three
// quarters of an em on either side of a neighbouring body baseline.
const scriptScale = 0.85;
const baselineTolerance = 0.1;
const stackReach = 0.75;
const size = (s: TextSpan) => s.em ?? s.bounds.height;
const origin = (s: TextSpan) => s.baseline ?? s.bounds.y + 0.8 * size(s);
const end = (s: TextSpan) => s.bounds.x + s.bounds.width;
const delimiter = /[\p{Ps}\p{Pe}√∛∜|‖]/u;
const citation = /^(?:[*∗†‡]+|\[?\d+(?:\s*[,\-–—]\s*\d+)*\]?)$/u;

// Attach smaller type to the nearest preceding base within a quarter em.
// Each base has its own scale, including a script acting as a nested base.
function scriptRole(spans: TextSpan[], mark: TextSpan) {
  let base: TextSpan | undefined;
  for (const s of spans) {
    if (size(mark) >= scriptScale * size(s)) continue;
    const gap = mark.bounds.x - end(s);
    if (Math.abs(gap) > 0.25 * (s.emWidth ?? size(s))) continue;
    const shift = Math.abs(origin(mark) - origin(s)) / size(s);
    if (shift < baselineTolerance || shift > 0.65) continue;
    if (!base || end(s) > end(base)) base = s;
  }
  if (!base) return;
  if (
    origin(mark) > origin(base) ||
    !citation.test(mark.text.replace(/\s/g, ""))
  )
    return "math";
  const anchor = base;
  const preceding = anchor.text.trimEnd();
  if (
    !/(?:\p{L}{2,}|[.!?。！？])$/u.test(preceding) ||
    /\p{Sm}\s*\p{L}+$/u.test(preceding)
  )
    return "math";
  const gap = 0.25 * (anchor.emWidth ?? size(anchor));
  const adjacentMath = spans.some((s) => {
    if (
      s === anchor ||
      Math.abs(origin(s) - origin(anchor)) >= size(anchor) * baselineTolerance
    )
      return false;
    return (
      (Math.abs(s.bounds.x - end(mark)) <= gap &&
        /^(?:[\p{Sm}*+\-]|\p{L}(?!\p{L}))/u.test(s.text.trimStart())) ||
      (Math.abs(anchor.bounds.x - end(s)) <= gap &&
        /[\p{Sm}*+\-]$/u.test(s.text.trimEnd()))
    );
  });
  return adjacentMath ? "math" : "citation";
}

export function hasVisualMath(input: TextSpan[]) {
  if (
    input.some(
      (s) =>
        illegalControl.test(s.text) ||
        /[\uFFFD\p{Co}]/u.test(s.text) ||
        isPDFDelimiterAssembly(s.text),
    )
  )
    return true;
  const candidates = input
    .filter((s) => s.text.trim())
    .sort((a, b) => origin(a) - origin(b));
  // Exclude attached citations before looking for stacks. Their raised
  // baseline can otherwise overlap the preceding line.
  const spans: TextSpan[] = [];
  const maxSize = candidates.reduce((max, s) => Math.max(max, size(s)), 0);
  for (const s of candidates) {
    const role =
      size(s) < scriptScale * maxSize ? scriptRole(candidates, s) : undefined;
    if (role === "math") return true;
    if (!role) spans.push(s);
  }
  const sizes = spans
    .filter((s) => !delimiter.test(s.text.trim()) || s.text.trim().length > 1)
    .map(size)
    .sort((a, b) => a - b);
  const body = sizes[Math.floor(sizes.length / 2)] ?? maxSize;
  for (const [i, a] of spans.entries()) {
    if (body && a.bounds.height > 1.35 * body && delimiter.test(a.text))
      return true;
    // Separate baselines must share a body em. Full rows advance by a
    // line, whereas stacked operands occupy the same horizontal slot.
    for (let j = i + 1; j < spans.length; j++) {
      const b = spans[j];
      const dy = origin(b) - origin(a);
      if (dy >= 2 * stackReach * maxSize) break;
      if (dy < baselineTolerance * Math.min(size(a), size(b))) continue;
      const width = Math.min(a.bounds.width, b.bounds.width);
      const overlap = horizontalOverlap(a.bounds, b.bounds);
      if (
        width
          ? overlap < 0.3 * width
          : Math.max(a.bounds.x, b.bounds.x) > Math.min(end(a), end(b))
      )
        continue;
      // Wider stacks need a neighbouring body baseline between both
      // operands. Without that witness two rows are just successive lines.
      if (dy < Math.min(body, Math.max(size(a), size(b)))) return true;
      const left = Math.min(a.bounds.x, b.bounds.x),
        right = Math.max(end(a), end(b));
      for (let k = i + 1; k < j; k++) {
        const s = spans[k];
        if (origin(s) <= origin(a) || origin(s) >= origin(b)) continue;
        const reach = Math.max(origin(s) - origin(a), origin(b) - origin(s));
        const distance = Math.min(
          Math.abs(end(s) - left),
          Math.abs(s.bounds.x - right),
        );
        if (reach < stackReach * size(s) && distance < (s.emWidth ?? size(s)))
          return true;
      }
    }
  }
  return false;
}

export function visualMathCrop(
  box: Box,
  group: TextSpan[],
  inline: Region[],
  extra: TextSpan[],
) {
  const evidence = inline.filter(
    (r) =>
      r.confidence >= minimumConfidence &&
      intersection(box, r.bounds) >= 0.5 * r.bounds.width * r.bounds.height,
  );
  const fragments = extra.filter((s) => intersection(box, s.bounds) > 0);
  if (!evidence.length && !fragments.length && !hasVisualMath(group)) return;
  return union([
    box,
    ...[...group, ...evidence, ...fragments].map((s) => s.bounds),
  ]);
}
