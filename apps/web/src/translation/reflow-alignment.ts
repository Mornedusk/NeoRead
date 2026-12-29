import { lcsMatches } from "../text-align";

/**
 * One rendered piece of a restored sentence, a character or an atomic span,
 * with the span [from, to) of extracted-text characters (spaces removed) it
 * stands for. Uncertain pieces have no projection. Spans
 * count UTF-16 code units, as `compact` text does, and never split a
 * character.
 */
interface Unit {
  node: Node;
  offset: number;
  /** Code units the rendered character takes. */
  length: number;
  atomic?: Element;
  span?: Span;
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
      if (!/\s/.test(key))
        keys.push({ key: /[.!?。！？]/u.test(key) ? "." : key, start, end });
  }
  return keys;
}
// Keep the same atomic evidence before rendering and in the DOM, including
// while the math worker is pending. KaTeX's textContent duplicates glyphs.
export type Token = string | { tex: string };
type Span = { from: number; to: number };

const mathSymbols = new Map(
  (
    "alpha:α beta:β gamma:γ delta:δ epsilon:ε zeta:ζ eta:η theta:θ iota:ι kappa:κ lambda:λ mu:μ " +
    "nu:ν xi:ξ omicron:ο pi:π rho:ρ sigma:σ tau:τ upsilon:υ phi:φ chi:χ psi:ψ omega:ω " +
    "perp:⊥ tilde:~ times:× cdot:· pm:± leq:≤ geq:≥ neq:≠ infty:∞ partial:∂ nabla:∇ sum:∑ int:∫ sqrt:√"
  )
    .split(" ")
    .map((pair) => {
      const [name, glyph] = pair.split(":");
      return [name, glyph];
    }),
);

// Markdown has already identified the math spans. Strip only the paired
// delimiters so native OCR-only paragraphs can match their literal TeX too.
export function formulaBody(text: string) {
  const delimiter = text.match(/^\$+/)?.[0];
  if (delimiter && text.endsWith(delimiter))
    return text.slice(delimiter.length, -delimiter.length);
  if (
    (text.startsWith("\\(") && text.endsWith("\\)")) ||
    (text.startsWith("\\[") && text.endsWith("\\]"))
  )
    return text.slice(2, -2);
  return text;
}

// Compare the glyphs, never the spelling of TeX commands. Extraction may
// lose scripts or move them elsewhere in the paragraph, but every native
// character claimed by the atom must occur in order in the formula.
function formulaMatches(gap: string, tex: string) {
  if (formulaBody(gap) === tex.replace(/\s/g, "")) return true;
  const glyphs = tex
    .replace(
      /\\([a-zA-Z]+)/g,
      (_, name: string) =>
        mathSymbols.get(name.toLowerCase().replace(/^var/, "")) ?? "",
    )
    .replace(/[{}^_]/g, "");
  const comparable = (text: string) =>
    foldedKeys(text.replace(/−/g, "-")).map(({ key }) => key);
  const expected = comparable(glyphs);
  let at = 0;
  // A PDF overprint can emit the tilde before or after its base. TeX
  // always writes the accent command first.
  const native = gap.replace(/(\p{L})[˜\u0303]/gu, "~$1").replace(/˜/g, "~");
  for (const key of comparable(native)) {
    const next = expected.indexOf(key, at);
    if (next < 0) return false;
    at = next + 1;
  }
  return at > 0;
}

// Find both extremal placements. Most OCR prose is a subsequence with the
// PDF's math glyphs omitted. Only edits require a bounded LCS comparison.
function orderedMatches(keys: string[], source: string[]) {
  const hits: (number | undefined)[] = [];
  let at = 0;
  for (const key of keys) {
    const next = source.indexOf(key, at);
    if (next < 0) {
      if (keys.length * source.length <= 1 << 20)
        return lcsMatches(keys, source);
      // Above the diff budget retain the ordered matches that both scans
      // can still prove, without allocating a paragraph-sized matrix.
      hits.push(undefined);
      continue;
    }
    hits.push(next);
    at = next + 1;
  }
  return hits;
}

export function projectUnits(source: string, tokens: Token[]) {
  const keys: string[] = [],
    owners: number[] = [];
  tokens.forEach((token, i) => {
    if (typeof token === "string")
      for (const { key } of foldedKeys(token)) {
        keys.push(key);
        owners.push(i);
      }
  });
  const anchor = foldedKeys(source);
  const raw = anchor.map((a) => a.key);
  const left = orderedMatches(keys, raw);
  const right = orderedMatches(keys.reverse(), raw.reverse());
  const spans = Array<Span | undefined>(tokens.length).fill(undefined);
  left.forEach((j, i) => {
    if (
      j === undefined ||
      right[owners.length - 1 - i] !== anchor.length - 1 - j
    )
      return;
    const k = owners[i];
    spans[k] = { from: spans[k]?.from ?? anchor[j].start, to: anchor[j].end };
  });
  // Only a single atom bounded by reliable neighbours can own a gap.
  // Missing punctuation does not invalidate the surrounding literal runs.
  const dense = source.replace(/\s/g, "");
  for (let i = 0; i < tokens.length;) {
    if (spans[i]) {
      i++;
      continue;
    }
    const first = i;
    const from = spans[i - 1]?.to ?? 0;
    let atom: { index: number; tex: string } | undefined,
      multiple = false,
      punctuationOnly = true;
    while (i < tokens.length && !spans[i]) {
      const token = tokens[i];
      if (typeof token !== "string") {
        if (atom !== undefined) multiple = true;
        atom = { index: i, tex: token.tex };
      } else if (!/^\p{P}$/u.test(token)) punctuationOnly = false;
      i++;
    }
    const to = spans[i]?.from ?? dense.length;
    if (multiple || from >= to) continue;
    const gap = dense.slice(from, to);
    if (atom) {
      if (punctuationOnly) {
        if (formulaMatches(gap, atom.tex)) spans[atom.index] = { from, to };
        continue;
      }
      // A letter at the edge of a formula can also occur inside it (for
      // P_rf, f_RMF MHz). Require exact literal edges before giving the
      // remaining gap to the atom. Never infer a boundary between atoms.
      const left = tokens.slice(first, atom.index).join("");
      const right = tokens.slice(atom.index + 1, i).join("");
      const start = from + left.length,
        end = to - right.length;
      if (
        start < end &&
        gap.startsWith(left) &&
        gap.endsWith(right) &&
        formulaMatches(dense.slice(start, end), atom.tex)
      ) {
        let cursor = from;
        for (let j = first; j < i; j++) {
          const token = tokens[j];
          const next = typeof token === "string" ? cursor + token.length : end;
          spans[j] = { from: cursor, to: next };
          cursor = next;
        }
      }
      continue;
    }
    // Punctuation substitutions are bounded by the same two literal
    // neighbours. Never project across omitted prose or guess a split.
    if (!punctuationOnly || !/^\p{P}+$/u.test(gap)) continue;
    const marks = Array.from(gap);
    if (marks.length !== i - first) continue;
    let cursor = from;
    for (const [j, mark] of marks.entries()) {
      spans[first + j] = { from: cursor, to: cursor + mark.length };
      cursor += mark.length;
    }
  }
  return spans;
}

function sentenceUnits(sentence: HTMLElement): Unit[] {
  const units: Unit[] = [],
    tokens: Token[] = [];
  const walker = document.createTreeWalker(sentence, NodeFilter.SHOW_TEXT);
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const span = node.parentElement?.closest<HTMLElement>("[data-tex]");
    if (span) {
      if (units.at(-1)?.atomic === span) continue;
      tokens.push({ tex: span.dataset.tex ?? "" });
      units.push({ node: span, offset: 0, length: 0, atomic: span });
      continue;
    }
    let offset = 0;
    for (const ch of node.textContent ?? "") {
      if (!/\s/.test(ch)) {
        tokens.push(ch);
        units.push({ node, offset, length: ch.length });
      }
      offset += ch.length;
    }
  }
  const spans = projectUnits(sentence.dataset.anchor ?? "", tokens);
  units.forEach((unit, i) => (unit.span = spans[i]));
  return units;
}

/** Ranges of a restored sentence that stand for its extracted span [s, e). */
function restoredRanges(sentence: HTMLElement, s: number, e: number) {
  const ranges: Range[] = [];
  let run: Range | undefined;
  const units = sentenceUnits(sentence);
  for (const u of units) {
    if (!u.span || u.span.from >= e || u.span.to <= s) {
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
  let s: number | undefined, e: number | undefined;
  for (const unit of sentenceUnits(sentence)) {
    // A mixed selection must not bridge an unverified formula via its
    // neighbouring literal spans. Keep the existing paragraph fallback.
    if (!unit.span) {
      if (unit.atomic && range.intersectsNode(unit.atomic)) return;
      continue;
    }
    const touched = unit.atomic
      ? range.intersectsNode(unit.atomic)
      : range.comparePoint(unit.node, unit.offset) === 0 &&
        range.comparePoint(unit.node, unit.offset + unit.length) === 0;
    if (touched) {
      s ??= unit.span.from;
      e = unit.span.to;
    }
  }
  if (s === undefined || e === undefined || s >= e) return;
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
