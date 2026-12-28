import { lcsMatches } from "../text-align";

/**
 * One rendered piece of a restored sentence, a character or an atomic span,
 * with the span [from, to) of extracted-text characters (spaces removed) it
 * stands for. An unmatched piece has an empty span at its position. Spans
 * count UTF-16 code units, as `compact` text does, and never split a
 * character.
 */
interface Unit {
  node: Node;
  offset: number;
  /** Code units the rendered character takes. */
  length: number;
  atomic?: Element;
  from: number;
  to: number;
}

interface Key {
  key: string;
  start: number;
  end: number;
}

function characterKeys(text: string) {
  let at = 0;
  return Array.from(text, (key) => {
    const start = at;
    at += key.length;
    return { key, start, end: at };
  });
}
/**
 * Non-space characters of `text` as comparison keys, each with the span
 * [start, end) of code units it comes from among non-space code units.
 * Compatibility forms fold, so a math italic letter or a ligature from the
 * extraction matches the plain letters a repair writes.
 */
function foldedKeys(text: string) {
  const keys: Key[] = [];
  const dense = text.replace(/\s/g, "");
  for (const { key: ch, start, end } of characterKeys(dense)) {
    for (const key of ch.normalize("NFKC").toLowerCase())
      if (!/\s/.test(key)) keys.push({ key, start, end });
  }
  return keys;
}
// Dense UTF-16 ends of the formula gaps. Exact runs on both sides pin
// the paragraph edges. Interior repeats must have a unique ordered placement.
export function formulaGaps(text: string, runs: string[]) {
  const source = text.replace(/\s/g, "");
  if (runs.length === 1) return source === runs[0] ? [] : undefined;
  const last = runs.length - 1;
  if (!source.startsWith(runs[0]) || !source.endsWith(runs[last])) return;
  const ends: number[] = [];
  let at = runs[0].length;
  for (let i = 1; i <= last; i++) {
    const start =
      i === last
        ? source.length - runs[i].length
        : source.indexOf(runs[i], at + 1);
    if (start <= at || (i !== last && !runs[i])) return;
    ends.push(start);
    at = start + runs[i].length;
  }
  for (let i = last - 1; i > 0; i--)
    if (
      source.lastIndexOf(runs[i], ends[i] - runs[i].length - 1) !== ends[i - 1]
    )
      return;
  return ends;
}

/**
 * Aligns a restored sentence's rendered text with its extracted text: plain
 * characters by longest common subsequence, and each formula to the extracted
 * characters left between its matched neighbours.
 */
function sentenceUnits(sentence: HTMLElement): Unit[] {
  const source = sentence.dataset.anchor ?? "";
  const units: Unit[] = [];
  const runs = sentence.hasAttribute("data-ocr") ? [""] : undefined;
  // Rendered keys, and the unit each comes from.
  const keys: string[] = [];
  const owners: number[] = [];
  const walker = document.createTreeWalker(sentence, NodeFilter.SHOW_TEXT);
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const span = node.parentElement?.closest<HTMLElement>("[data-tex]");
    if (span) {
      if (units.at(-1)?.atomic === span) continue;
      runs?.push("");
      units.push({
        node: span,
        offset: 0,
        length: 0,
        atomic: span,
        from: 0,
        to: 0,
      });
      continue;
    }
    const text = node.textContent ?? "";
    let offset = 0;
    for (const ch of text) {
      if (!/\s/.test(ch)) {
        if (runs) runs[runs.length - 1] += ch;
        else
          for (const { key } of foldedKeys(ch)) {
            keys.push(key);
            owners.push(units.length);
          }
        units.push({ node, offset, length: ch.length, from: 0, to: 0 });
      }
      offset += ch.length;
    }
  }
  if (runs) {
    const gaps = formulaGaps(source, runs);
    if (!gaps) return [];
    let at = 0,
      atom = 0;
    for (const unit of units) {
      unit.from = at;
      at = unit.atomic ? gaps[atom++] : at + unit.length;
      unit.to = at;
    }
    return units;
  }
  const anchor = foldedKeys(source);
  const size = source.replace(/\s/g, "").length;
  // The extracted span each unit's matched keys cover.
  const spans: ([number, number] | undefined)[] = units.map(() => undefined);
  // Layout-only formatting normally preserves every key. Avoid a quadratic
  // comparison for those paragraphs, including long unsplit PDF lines.
  const exact =
    keys.length === anchor.length &&
    keys.every((key, i) => key === anchor[i].key);
  const matches = exact
    ? keys.map((_, i) => i)
    : lcsMatches(
        keys,
        anchor.map((a) => a.key),
      );
  matches.forEach((j, i) => {
    if (j === undefined) return;
    const { start, end } = anchor[j];
    const span = spans[owners[i]];
    spans[owners[i]] = span
      ? [Math.min(span[0], start), Math.max(span[1], end)]
      : [start, end];
  });
  units.forEach((u, k) => {
    const own = spans[k];
    if (own) {
      [u.from, u.to] = own;
      return;
    }
    // Between the matched neighbours: a formula covers that gap, an unmatched
    // character sits at its start.
    let before = 0,
      after = size;
    for (let j = k - 1; j >= 0; j--)
      if (spans[j]) {
        before = spans[j]![1];
        break;
      }
    for (let j = k + 1; j < units.length; j++)
      if (spans[j]) {
        after = spans[j]![0];
        break;
      }
    u.from = before;
    u.to = u.atomic ? Math.max(before, after) : before;
  });
  return units;
}

// Whether a unit lies in the extracted span [s, e). A formula overlapping it
// counts whole; an empty span counts when the text on both sides does.
const unitIn = (u: Unit, s: number, e: number) =>
  u.to > u.from ? u.from < e && u.to > s : s < u.from && u.from < e;

/** Ranges of a restored sentence that stand for its extracted span [s, e). */
function restoredRanges(sentence: HTMLElement, s: number, e: number) {
  const ranges: Range[] = [];
  let run: Range | undefined;
  const units = sentenceUnits(sentence);
  if (!units.length && sentence.hasAttribute("data-ocr")) {
    const range = document.createRange();
    range.selectNodeContents(sentence);
    return [range];
  }
  for (const u of units) {
    if (!unitIn(u, s, e)) {
      run = undefined;
      continue;
    }
    if (u.atomic) {
      const range = document.createRange();
      range.selectNode(u.atomic);
      ranges.push(range);
      run = undefined;
    } else if (
      run?.endContainer === u.node &&
      run.endOffset <= u.offset + u.length
    ) {
      run.setEnd(u.node, u.offset + u.length);
    } else {
      run = document.createRange();
      run.setStart(u.node, u.offset);
      run.setEnd(u.node, u.offset + u.length);
      ranges.push(run);
    }
  }
  return ranges;
}

/**
 * The extracted text a selection covers in a restored sentence: the selected
 * characters, and any touched formula whole.
 */
export function restoredSelection(sentence: HTMLElement, range: Range) {
  const units = sentenceUnits(sentence);
  const touched = units.filter((u) =>
    u.atomic
      ? range.intersectsNode(u.atomic)
      : range.comparePoint(u.node, u.offset) === 0 &&
        range.comparePoint(u.node, u.offset + u.length) === 0,
  );
  if (!touched.length) return;
  const s = touched[0].from,
    e = touched[touched.length - 1].to;
  if (s >= e) return;
  const text = sentence.dataset.anchor ?? "";
  let at = 0,
    start = 0;
  for (let i = 0; i < text.length; i++) {
    if (/\s/.test(text[i])) continue;
    if (at === s) start = i;
    if (++at === e) return { start, end: i + 1 };
  }
}

/** Ranges of the span [start, end) of text without spaces across sentences. */
export function spanRanges(
  sentences: HTMLElement[],
  texts: string[],
  start: number,
  end: number,
): Range[] {
  let offset = 0;
  return sentences.flatMap((s, i) => {
    const from = offset;
    offset += texts[i].length;
    if (offset <= start || from >= end) return [];
    const a = Math.max(start, from) - from,
      b = Math.min(end, offset) - from;
    return s.dataset.anchor ? restoredRanges(s, a, b) : plainRanges(s, a, b);
  });
}

// Ranges of the non-space characters [a, b) of a plain sentence.
function plainRanges(sentence: HTMLElement, a: number, b: number) {
  const ranges: Range[] = [];
  const walker = document.createTreeWalker(sentence, NodeFilter.SHOW_TEXT);
  let node: Node | null,
    n = 0;
  while ((node = walker.nextNode())) {
    const text = node.textContent ?? "";
    let from = -1,
      to = -1;
    for (let k = 0; k < text.length; k++) {
      if (/\s/.test(text[k])) continue;
      if (n >= a && n < b) {
        if (from < 0) from = k;
        to = k + 1;
      }
      n++;
    }
    if (from < 0) continue;
    const range = document.createRange();
    range.setStart(node, from);
    range.setEnd(node, to);
    ranges.push(range);
  }
  return ranges;
}
