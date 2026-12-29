import {
  horizontalOverlap,
  isPDFDelimiterAssembly,
  union,
} from "@neoread/core/pdf";
import type { TextSpan } from "./layout-regions";
import { illegalControl } from "./layout-text";

const size = (s: TextSpan) => s.em ?? s.bounds.height;
const horizontalEm = (s: TextSpan) => s.emWidth ?? size(s);
const origin = (s: TextSpan) => s.baseline ?? s.bounds.y + 0.8 * size(s);
const end = (s: TextSpan) => s.bounds.x + s.bounds.width;
const delimiter = /[\p{Ps}\p{Pe}√∛∜|‖]/u;
const citation = /^(?:[*∗†‡]+|\[?\p{Nd}+(?:[,\-–—]\p{Nd}+)*\]?)$/u;
// A value followed by an optional SI prefix and a case-sensitive unit
// symbol. A short prose word or an acronym after a count is not a unit.
const quantity =
  /\p{Nd}\s*(?:da|[qryzafpnµμmcdhkMGTPEZYRQ])?(?:[mgsAKNJWCVFΩSTHLl]|mol|cd|Hz|Pa|Wb|rad|sr|Bq|Gy|Sv|kat|eV)$/u;
// Ignore overprint jitter. A quarter em is a word space, and the outer
// quarter of a neighbouring line's em must not attract this line's type.
const jitter = 0.1,
  space = 0.25,
  reach = 1 - space;
const sameBaseline = (a: TextSpan, b: TextSpan) =>
  Math.abs(origin(a) - origin(b)) < jitter * Math.min(size(a), size(b));
const touching = (a: TextSpan, b: TextSpan) =>
  Math.abs(end(a) - b.bounds.x) <= space * horizontalEm(a);
// Membership in the physical line is weaker than attachment to a base.
// A fraction can be separated from the surrounding text by a word space.
const nearby = (a: TextSpan, b: TextSpan) =>
  Math.max(b.bounds.x - end(a), a.bounds.x - end(b)) <= reach * horizontalEm(a);

interface Run extends TextSpan {
  parts: TextSpan[];
  support: number;
}
// First recover the horizontal runs on each physical baseline, independently
// of stream order. Retain the original parts for overlap and local scale.
function runs(input: TextSpan[]) {
  const levels: TextSpan[][] = [];
  for (const s of input
    .filter((s) => s.text.trim())
    .sort((a, b) => origin(a) - origin(b))) {
    const level = levels.at(-1);
    if (level && sameBaseline(level[0], s)) level.push(s);
    else levels.push([s]);
  }
  return levels.flatMap((level) => {
    const result: Run[] = [];
    const support = level.reduce((n, s) => n + s.text.trim().length, 0);
    for (const s of level.sort((a, b) => a.bounds.x - b.bounds.x)) {
      const last = result.at(-1);
      if (
        last &&
        touching(last, s) &&
        Math.abs(size(last) - size(s)) < jitter * size(last)
      ) {
        // A nearby run can share a baseline without sharing a word.
        // Preserve gaps larger than positioning jitter for lexical tests.
        if (s.bounds.x - end(last) > jitter * horizontalEm(last))
          last.text += " ";
        last.text += s.text;
        last.parts.push(s);
        last.bounds = union([last.bounds, s.bounds]);
      } else
        result.push({
          ...s,
          baseline: origin(s),
          em: size(s),
          parts: [s],
          support,
        });
    }
    return result;
  });
}

interface Line {
  body: Run[];
  layers: Map<Run, Run | undefined>;
}
function lines(input: Run[]) {
  const rows: Line[] = [];
  // Full-size type establishes the baseline before reduced scripts. Prefer
  // longer baselines at equal size, then the left base before its script.
  for (const run of input.sort(
    (a, b) =>
      size(b) - size(a) ||
      b.support - a.support ||
      a.bounds.x - b.bounds.x ||
      b.bounds.width - a.bounds.width,
  )) {
    let nearest: Line | undefined;
    let distance = Infinity;
    let base: Run | undefined;
    for (const row of rows) {
      const anchor = row.body[0];
      if (sameBaseline(anchor, run)) {
        nearest = row;
        break;
      }
      for (const s of [...row.body, ...row.layers.keys()]) {
        // A shared baseline end is stronger evidence than overlap with
        // the preceding line, even if a raised citation is closer to it.
        const offset = Math.abs(origin(s) - origin(run));
        if (
          offset > Math.min(reach * size(s), size(run)) ||
          sameBaseline(s, run)
        )
          continue;
        const atEnd = touching(s, run);
        if (!atEnd && (row.layers.has(s) || base || !nearby(s, run))) continue;
        if (Boolean(base) === atEnd && offset >= distance) continue;
        base = atEnd ? s : undefined;
        nearest = row;
        distance = offset;
      }
    }
    if (!nearest) rows.push({ body: [run], layers: new Map() });
    else if (sameBaseline(nearest.body[0], run)) nearest.body.push(run);
    else nearest.layers.set(run, base);
  }
  return rows;
}

function isCitation(base: Run, mark: Run, row: Line) {
  const text = base.text.trimEnd();
  const raised = mark.text.normalize("NFKC").replace(/\s/g, "");
  if (
    origin(mark) >= origin(base) ||
    !citation.test(raised) ||
    !/(?:\p{L}{2,}|[.,;:!?。，；：！？])$/u.test(text)
  )
    return false;
  // A numeric quantity and its unit can occupy one PDF run or
  // separate runs. Look left only on this baseline and across a local gap.
  let previous: Run | undefined;
  for (const s of row.body) {
    if (
      s !== base &&
      end(s) <= base.bounds.x &&
      nearby(base, s) &&
      (!previous || end(s) > end(previous))
    )
      previous = s;
  }
  const context = previous ? previous.text + " " + text : text;
  if (
    (quantity.test(context) && /^\p{Nd}+$/u.test(raised)) ||
    /[\p{Sm}*+\-]\s*\p{L}+$/u.test(context)
  )
    return false;
  return !row.body.some(
    (s) =>
      s !== base &&
      s.bounds.x >= mark.bounds.x &&
      s.bounds.x <= end(mark) + space * horizontalEm(base) &&
      /^(?:\p{L}$|(?:\p{L}\s*)?[\p{Sm}*+\-])/u.test(s.text.trim()),
  );
}

function stacked(a: TextSpan, b: TextSpan) {
  if (sameBaseline(a, b)) return false;
  const width = Math.min(a.bounds.width, b.bounds.width);
  return width
    ? horizontalOverlap(a.bounds, b.bounds) >= 0.3 * width
    : Math.max(a.bounds.x, b.bounds.x) <= Math.min(end(a), end(b));
}

function mathematical(row: Line) {
  const body = row.body.flatMap((run) => run.parts);
  const sizes = body
    .filter((s) => !delimiter.test(s.text.trim()) || s.text.trim().length > 1)
    .map(size)
    .sort((a, b) => a - b);
  const em = sizes[Math.floor(sizes.length / 2)];
  if (
    em &&
    body.some((s) => delimiter.test(s.text) && s.bounds.height > 1.35 * em)
  )
    return true;
  const visible = [...body];
  for (const [mark, base] of row.layers) {
    if (base) {
      if (!row.layers.has(base) && isCitation(base, mark, row)) continue;
      return true;
    }
    if (mark.parts.some((a) => visible.some((b) => stacked(a, b)))) return true;
    visible.push(...mark.parts);
  }
  return false;
}

export function hasVisualMath(input: TextSpan[]) {
  // Compare type along its own baseline. A rotated line's advance is not
  // delimiter height, and perpendicular runs cannot be each other's scripts.
  const directions = new Map<number, TextSpan[]>();
  for (const s of input) {
    if (
      illegalControl.test(s.text) ||
      /[\uFFFD\p{Co}]/u.test(s.text) ||
      isPDFDelimiterAssembly(s.text)
    )
      return true;
    const angle = s.rotated?.angle ?? 0;
    const group = directions.get(angle) ?? [];
    group.push(s.rotated ? { ...s, ...s.rotated } : s);
    directions.set(angle, group);
  }
  for (const group of directions.values())
    if (lines(runs(group)).some(mathematical)) return true;
  return false;
}
