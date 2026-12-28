import { isPDFDelimiterAssembly, pdfOverAccents } from "@neoread/core/pdf";
import { union } from "./layout-geometry";
import {
  partitionText,
  type ReadingRegion,
  type Region,
  type TextPartition,
  type TextSpan,
} from "./layout-regions";

// The label an entry opens with: "[12]", "[BS+09]", "(12)", "12." or "12)".
const referenceMarker =
  /^(?:\[([^\]\s]{1,24})\]|\((\d{1,4})\)|(\d{1,4})[.)])(?=\s|$)/u;
const median = (values: number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;

// Run after math-font decoding: Distiller uses control codes as glyph slots.
// Strip residual controls before measuring text, preserving tabs and newlines.
export function cleanTextSpans(spans: TextSpan[]) {
  const controls = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
  const clean: TextSpan[] = [];
  for (const span of spans) {
    const text = span.text.replace(controls, "");
    if (!text.trim()) continue;
    const mathText = span.mathText?.replace(controls, "");
    clean.push(
      text === span.text && mathText === span.mathText
        ? span
        : { ...span, text, mathText },
    );
  }
  return clean;
}
/**
 * A bibliography region's lines grouped per entry. The layout model usually
 * returns a column of references as one region. Entries are told apart by, in
 * order of preference, their labels, a hanging indent, or the extra space
 * between them. Lines before the first entry continue one from the previous
 * region. A region that shows none of these stays whole.
 */
function referenceEntries(lines: TextSpan[][]): TextSpan[][][] {
  if (lines.length < 2) return [lines];
  const height = median(lines.map((l) => l[0].bounds.height));
  const xs = lines.map((l) => l[0].bounds.x);
  const left = Math.min(...xs);
  const starts =
    labelledStarts(lines, xs, left, height) ??
    hangingStarts(xs, left, height) ??
    spacedStarts(lines, height);
  if (!starts) return [lines];
  const entries: TextSpan[][][] = [];
  lines.forEach((line, i) => {
    if (starts[i] || !entries.length) entries.push([line]);
    else entries.at(-1)!.push(line);
  });
  return entries;
}
/**
 * Lines opening with an entry label left of the wrapped lines' indent.
 * Right-aligned labels, "[9]" above "[10]", still sit left of that indent.
 * Numeric labels must count upwards, so a wrapped line that starts with
 * "117." or "2024." is not mistaken for an entry.
 */
function labelledStarts(
  lines: TextSpan[][],
  xs: number[],
  left: number,
  height: number,
) {
  const labels = lines.map((l) => referenceMarker.exec(spanText(l)));
  const wrapped = xs.filter((_, i) => !labels[i]);
  const indent = wrapped.length ? median(wrapped) : left;
  const hanging = indent - left > height * 0.5;
  const starts = lines.map(() => false);
  let previous: number | undefined;
  labels.forEach((label, i) => {
    if (!label) return;
    if (hanging ? xs[i] > indent - height * 0.3 : xs[i] - left > height * 0.5)
      return;
    const number = Number(label[2] ?? label[3] ?? label[1]);
    if (Number.isInteger(number)) {
      if (
        previous !== undefined &&
        (number <= previous || number > previous + 5)
      )
        return;
      previous = number;
    }
    starts[i] = true;
  });
  const count = starts.filter(Boolean).length;
  return count >= (hanging ? 1 : 2) ? starts : undefined;
}
/** Unlabelled author–year entries whose wrapped lines are indented. */
function hangingStarts(xs: number[], left: number, height: number) {
  const flush = xs.map((x) => x - left <= height * 0.5);
  const indented = flush.filter((f) => !f).length;
  // Most entries wrap, so indented lines are common, not strays.
  return indented * 2 >= xs.length - indented && xs.length - indented >= 2
    ? flush
    : undefined;
}
/** Entries set flush but separated by more space than their own lines. */
function spacedStarts(lines: TextSpan[][], height: number) {
  const gaps = lines
    .slice(1)
    .map((l, i) => l[0].bounds.y - lines[i][0].bounds.y);
  const usual = median(gaps);
  const wide = gaps.map((gap) => gap > usual + height * 0.3);
  const count = wide.filter(Boolean).length;
  return count && count * 2 < gaps.length ? [true, ...wide] : undefined;
}
// The size of the type determines rows and scripts. A short extension
// glyph at body size is still a full-size operator.
const fontSize = (s: TextSpan) => s.em ?? s.bounds.height;
const sameLine = (a: TextSpan, b: TextSpan) =>
  Math.abs(a.bounds.y - b.bounds.y) < Math.min(fontSize(a), fontSize(b)) * 0.45;

// PDF.js boxes cover the font em, not the ink. A full-size AIP tilde
// overlaps most of its base's box (rise 0.24 em). Require both a raised
// centre and a raised origin, so different font ascents cannot turn an
// infix operator into a mark. Keep full-size glyphs on the row above out.
function accentBase(mark: TextSpan, spans: TextSpan[]) {
  const m = mark.bounds;
  const centre = m.x + m.width / 2;
  let best: { base: TextSpan; index: number; rise: number } | undefined;
  for (const base of spans) {
    const b = base.bounds;
    if (centre < b.x || centre >= b.x + b.width || !b.height) continue;
    const rise = (b.y + b.height / 2 - m.y - m.height / 2) / b.height;
    if (
      rise < 0.15 ||
      rise > 0.85 ||
      m.y + m.height < b.y - b.height * 0.2 ||
      (mark.baseline !== undefined &&
        base.baseline !== undefined &&
        base.baseline - mark.baseline < b.height * 0.1) ||
      (best && best.rise <= rise)
    )
      continue;
    const letters = Array.from(base.text);
    const index = Math.floor(((centre - b.x) / b.width) * letters.length);
    if (/^\p{L}$/u.test(letters[index]) && !pdfOverAccents.has(letters[index]))
      best = { base, index, rise };
  }
  return best;
}

// Resolve overlays before measuring the body or grouping rows. Each pair
// travels with the base's box, even when the mark was painted first.
function accentedSpans(spans: TextSpan[]) {
  const overlays = new Map<TextSpan, { letters: string[]; raw: TextSpan[] }>();
  const used = new Set<TextSpan>();
  for (const mark of spans) {
    const accent = pdfOverAccents.get(mark.text.trim());
    if (!accent) continue;
    const match = accentBase(mark, spans);
    if (!match) continue;
    const { base, index } = match;
    const overlay = overlays.get(base) ?? {
      letters: Array.from(base.text),
      raw: [base],
    };
    overlay.letters[index] += accent;
    overlay.raw.push(mark);
    overlays.set(base, overlay);
    used.add(mark);
  }
  if (!used.size) return spans;
  const order = new Map(spans.map((s, i) => [s, i]));
  return spans
    .filter((s) => !used.has(s))
    .map((base) => {
      const overlay = overlays.get(base);
      if (!overlay) return base;
      overlay.raw.sort((a, b) => order.get(a)! - order.get(b)!);
      return {
        ...base,
        text: spanText(overlay.raw),
        mathText: overlay.letters.join(""),
      };
    });
}

/**
 * Spans grouped into lines in reading order. Body-sized spans form the lines;
 * a smaller span (a subscript or superscript) joins the line its centre falls
 * in, so it stays after the character it belongs to instead of moving to the
 * end of the line.
 */
export function readingLines(input: TextSpan[]): TextSpan[][] {
  // Construction pieces can straddle several rows. They must never set a
  // line's origin or attract the scripts of nearby letters.
  const pieces: TextSpan[] = [],
    content: TextSpan[] = [];
  for (const span of input)
    (isPDFDelimiterAssembly(span.text) ? pieces : content).push(span);
  const spans = accentedSpans(content);
  const body = median(spans.map(fontSize));
  const small = (s: TextSpan) => fontSize(s) < body * 0.85;
  // PDF content streams can list columns out of order. Sort only inside one
  // detected region.
  const lines: TextSpan[][] = [];
  // A radical's glyph can sit above the baseline of its operand, overlapping
  // the preceding line. Place it after the ordinary lines have been formed.
  const radical = (s: TextSpan) => s.text.trim() === "√";
  for (const span of [...spans]
    .filter((s) => !small(s) && !radical(s))
    .sort((a, b) => a.bounds.y - b.bounds.y)) {
    const line = lines.find((l) => sameLine(l[0], span));
    if (line) line.push(span);
    else lines.push([span]);
  }
  for (const span of spans.filter(radical)) {
    const right = span.bounds.x + span.bounds.width;
    const candidates = lines
      .flatMap((line) =>
        line.flatMap((other) => {
          const gap = other.bounds.x - right;
          const overlap =
            Math.min(
              span.bounds.y + span.bounds.height,
              other.bounds.y + other.bounds.height,
            ) - Math.max(span.bounds.y, other.bounds.y);
          return gap >= -span.bounds.width * 0.25 &&
            gap <= span.bounds.width &&
            overlap >= Math.min(span.bounds.height, other.bounds.height) * 0.1
            ? [{ line, gap: Math.abs(gap) }]
            : [];
        }),
      )
      .sort((a, b) => a.gap - b.gap);
    const line = candidates[0]?.line ?? lines.find((l) => sameLine(l[0], span));
    if (line) line.push(span);
    else lines.push([span]);
  }
  for (const span of spans.filter((s) => small(s) && !radical(s))) {
    const centre = span.bounds.y + fontSize(span) / 2;
    const line = lines.find(
      (l) =>
        centre >= l[0].bounds.y && centre <= l[0].bounds.y + fontSize(l[0]),
    );
    if (line) line.push(span);
    else lines.push([span]);
  }
  for (const piece of pieces) {
    const line = lines.find((l) => sameLine(l[0], piece));
    if (line) line.push(piece);
    else lines.push([piece]);
  }
  return lines
    .sort((a, b) => a[0].bounds.y - b[0].bounds.y)
    .map((line) =>
      splitEnclosing(line).sort((a, b) => a.bounds.x - b.bounds.x),
    );
}
// A math-font item can hold both brackets of a group, "( )", while other
// items draw the content between them. The opening token keeps its place and
// the remaining tokens follow the enclosed content.
function splitEnclosing(line: TextSpan[]) {
  return line.flatMap((span): TextSpan[] => {
    const tokens =
      span.math && !span.mathText ? span.text.trim().split(/\s+/) : [];
    if (tokens.length < 2) return [span];
    const { x, width } = span.bounds;
    const inside = line.filter(
      (other) =>
        other !== span && other.bounds.x > x && other.bounds.x < x + width,
    );
    if (!inside.length) return [span];
    const end = Math.max(...inside.map((o) => o.bounds.x + o.bounds.width));
    const unit = width / span.text.length;
    return tokens.map((text, i) => ({
      text,
      em: span.em,
      math: true,
      bounds: {
        ...span.bounds,
        // Later tokens keep their order at the content's end.
        x: i ? end + i * 1e-6 : x,
        width: unit * text.length,
      },
    }));
  });
}
/**
 * Text for the translation model. Smaller spans above or below their line's
 * centre are written as ^{…} and _{…} after the text they follow, so inline
 * formulas reach the model with their scripts. Block text keeps the plain
 * form that the PDF text layer matches.
 */
function scriptText(lines: TextSpan[][]) {
  const body = median(lines.flat().map(fontSize));
  const small = (s: TextSpan) => fontSize(s) < body * 0.85;
  const centre = (s: TextSpan) => s.bounds.y + fontSize(s) / 2;
  return lines
    .map((line) => {
      const base = line
        .filter((s) => !small(s))
        .map(centre)
        .sort((a, b) => a - b);
      if (!base.length) return line.map((s) => s.mathText ?? s.text).join(" ");
      const middle = base[Math.floor(base.length / 2)];
      let out = "";
      let sup = "",
        sub = "";
      for (const span of line) {
        let text = (span.mathText ?? span.text).replace(/\s+/g, " ").trim();
        if (!text) continue;
        const offset = centre(span) - middle;
        if (small(span) && Math.abs(offset) > body * 0.1) {
          // PDF.js can merge a script with the prose after it: "4 both", "5;".
          const [, script, after] = /^(.+?)([.,;:]?(?: \p{L}.*)?)$/u.exec(
            text,
          )!;
          if (offset < 0) sup += script;
          else sub += script;
          if (!after) continue;
          text = after;
        }
        if (sup) out += `^{${sup}}`;
        if (sub) out += `_{${sub}}`;
        sup = sub = "";
        out += " " + text;
      }
      if (sup) out += `^{${sup}}`;
      if (sub) out += `_{${sub}}`;
      return out;
    })
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}
export function joinSpans(spans: TextSpan[]) {
  return spanText(readingLines(spans).flat());
}
export function spanText(spans: TextSpan[]) {
  return spans
    .map((s) => s.text)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}
function joinLines(spans: TextSpan[], lines: TextSpan[][]) {
  if (!spans.length) return "";
  // Horizontal gaps become spaces at the region's median character width.
  const widths = spans
    .map((s) => s.bounds.width / Math.max(1, s.text.trim().length))
    .sort((a, b) => a - b);
  const char = widths[Math.floor(widths.length / 2)] || 1;
  const spaces = (gap: number, least: number) =>
    " ".repeat(
      gap <= char * 0.15
        ? 0
        : Math.min(40, Math.max(least, Math.round(gap / char))),
    );
  const left = Math.min(...spans.map((s) => s.bounds.x));
  return lines
    .map((line) => {
      let text = spaces(line[0].bounds.x - left, 0),
        end = line[0].bounds.x;
      line.forEach((span, i) => {
        if (i) text += spaces(span.bounds.x - end, 1);
        text += span.text.replace(/\s+/g, " ").trim();
        end = Math.max(end, span.bounds.x + span.bounds.width);
      });
      return text.trimEnd();
    })
    .join("\n");
}

function blockText(
  lines: TextSpan[][],
): Pick<ReadingRegion, "text" | "mathText"> {
  const text = spanText(lines.flat());
  const mathText = scriptText(lines);
  return mathText === text ? { text } : { text, mathText };
}

function regionText(label: string, spans: TextSpan[]) {
  const lines = readingLines(spans);
  return label === "algorithm"
    ? { text: joinLines(spans, lines) }
    : blockText(lines);
}

// Repair uses the cached geometry as-is, even for multi-line contents and references.
export function fixedText(
  regions: Pick<Region, "label" | "bounds">[],
  spans: TextSpan[],
) {
  const { groups, unmatched } = partitionText(regions, cleanTextSpans(spans));
  return {
    fields: groups.map((group, i) => regionText(regions[i].label, group)),
    unmatched: joinSpans(unmatched),
  };
}

function splitRegion(region: Region, group: TextSpan[]): ReadingRegion[] {
  const reference =
    region.label === "reference" || region.label === "reference_content";
  if (!group.length || (!reference && region.label !== "content"))
    return [{ ...region, ...regionText(region.label, group) }];
  const lines = readingLines(group);
  const pieces = reference
    ? referenceEntries(lines)
    : lines.map((line) => [line]);
  const label = reference ? "reference_content" : region.label;
  return pieces.map((piece) => ({
    ...region,
    label,
    bounds:
      pieces.length > 1 || region.label === "reference"
        ? union(piece.flat().map((span) => span.bounds))
        : region.bounds,
    ...blockText(piece),
  }));
}

// Split only after ownership is final so competing regions cannot claim a row twice.
export function readingBlocks(regions: Region[], final: TextPartition) {
  const pieces = regions.map((region, i) =>
    splitRegion(region, final.groups[i]),
  );
  // The model's reading order can swap neighbouring entries, and lines kept
  // by the outer box belong between them. Read a bibliography's entries by
  // column, then top to bottom, from where its first entry was ordered. The
  // outer box and entry boxes left empty are not blocks of their own.
  for (const [outer, inner] of final.nests) {
    const members = [outer, ...inner];
    const entries = members
      .flatMap((i) => pieces[i].filter((b) => b.text))
      .sort((a, b) =>
        a.bounds.x + a.bounds.width <= b.bounds.x
          ? -1
          : b.bounds.x + b.bounds.width <= a.bounds.x
            ? 1
            : a.bounds.y - b.bounds.y,
      );
    // Without a text layer retain the outer bibliography for one scan crop.
    if (!entries.length) {
      for (const i of inner) pieces[i] = [];
      continue;
    }
    for (const i of members) pieces[i] = [];
    pieces[Math.min(...inner)] = entries;
  }
  const blocks = pieces.flat();
  return { blocks, unmatched: joinSpans(final.unmatched) };
}
