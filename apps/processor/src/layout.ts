import { readingRanks } from "./d2ro";
import { orderPageBlocks } from "./reading-order";
export const labels = [
  "abstract",
  "algorithm",
  "aside_text",
  "chart",
  "content",
  "display_formula",
  "doc_title",
  "figure_title",
  "footer",
  "footer_image",
  "footnote",
  "formula_number",
  "header",
  "header_image",
  "image",
  "inline_formula",
  "number",
  "paragraph_title",
  "reference",
  "reference_content",
  "seal",
  "table",
  "text",
  "vertical_text",
  "vision_footnote",
] as const;
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface Region {
  label: string;
  confidence: number;
  order: number;
  bounds: Box;
}
export interface TextSpan {
  text: string;
  bounds: Box;
  /** From a math font whose codes were restored to Unicode. */
  math?: true;
}
export const isAsset = (label: string) =>
  [
    "algorithm",
    "chart",
    "image",
    "table",
    "display_formula",
    "inline_formula",
  ].includes(label);
const horizontalOverlap = (a: Box, b: Box) =>
  Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
export function intersection(a: Box, b: Box) {
  return (
    horizontalOverlap(a, b) *
    Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))
  );
}
const minimumConfidence = 0.5;
// Dense plots, embeddings and structures often score below the general
// threshold. readingRegions keeps such panels only inside a captioned figure.
// The reading settings adjust the panel threshold within 0.2–0.5.
export const defaultPanelConfidence = 0.25;
const isPanel = (label: string) => label === "chart" || label === "image";
// The official V4 graph applies sigmoid and TopK and emits rows of
// [class, probability, x1, y1, ..., x4, y4] in the resized image.
export function decodeRegions(
  {
    detections,
    queries,
    relative,
    successor,
  }: {
    detections: Float32Array;
    queries: BigInt64Array;
    relative: Float32Array;
    successor: Float32Array;
  },
  width: number,
  height: number,
  panelConfidence = defaultPanelConfidence,
): Region[] {
  const count = queries.length;
  if (
    detections.length !== count * 10 ||
    relative.length !== count * count ||
    successor.length !== count * count
  )
    throw new Error("版面模型输出尺寸无效");

  const boxes: (Omit<Region, "order"> & { query: number })[] = [];
  for (let row = 0; row < count; row++) {
    const i = row * 10;
    const label = labels[detections[i]],
      confidence = detections[i + 1];
    if (
      !label ||
      !Number.isFinite(confidence) ||
      confidence > 1 ||
      confidence < (isPanel(label) ? panelConfidence : minimumConfidence)
    )
      continue;
    const xs = [2, 4, 6, 8].map((k) => detections[i + k] / width);
    const ys = [3, 5, 7, 9].map((k) => detections[i + k] / height);
    if (!xs.every(Number.isFinite) || !ys.every(Number.isFinite)) continue;
    const x = Math.max(0, Math.min(...xs));
    const y = Math.max(0, Math.min(...ys));
    const bounds = {
      x,
      y,
      width: Math.min(1, Math.max(...xs)) - x,
      height: Math.min(1, Math.max(...ys)) - y,
    };
    if (bounds.width <= 0 || bounds.height <= 0) continue;
    if (label === "image" && bounds.width * bounds.height > 0.9) continue;
    const query = Number(queries[row]);
    if (query < 0 || query >= count) throw new Error("版面模型查询索引无效");
    boxes.push({ label, confidence, bounds, query });
  }
  // PaddleX ranks the confidence-filtered queries before NMS.
  const ranks = readingRanks(
    boxes.map((box) => box.query),
    relative,
    successor,
    count,
  );
  const ranked = boxes.map(({ query, ...box }) => ({
    ...box,
    order: ranks.get(query)!,
  }));
  const kept: Region[] = [];
  for (const b of ranked.sort((a, b) => b.confidence - a.confidence)) {
    if (
      kept.some((a) => {
        const shared = intersection(a.bounds, b.bounds);
        const union =
          a.bounds.width * a.bounds.height +
          b.bounds.width * b.bounds.height -
          shared;
        return shared / union > (a.label === b.label ? 0.6 : 0.98);
      })
    )
      continue;
    kept.push(b);
  }
  // A weak box spanning a whole figure duplicates the panels detected in it.
  return kept
    .filter(
      (b) =>
        b.confidence >= minimumConfidence ||
        !isPanel(b.label) ||
        !kept.some(
          (a) =>
            a !== b &&
            isPanel(a.label) &&
            intersection(a.bounds, b.bounds) >
              0.8 * a.bounds.width * a.bounds.height,
        ),
    )
    .sort((a, b) => a.order - b.order);
}
/**
 * The model boxes a bibliography as a whole and each entry inside it. Maps
 * each outer box's index to its entries' indices.
 */
function bibliographies(regions: Region[]) {
  const nests = new Map<number, number[]>();
  regions.forEach((outer, i) => {
    if (outer.label !== "reference") return;
    const inner = regions.flatMap((r, j) =>
      r.label === "reference_content" &&
      intersection(outer.bounds, r.bounds) >
        r.bounds.width * r.bounds.height * 0.5
        ? [j]
        : [],
    );
    if (inner.length) nests.set(i, inner);
  });
  return nests;
}
// Each span belongs to at most one region. Unmatched spans are retained separately.
function partitionText(regions: Region[], spans: TextSpan[]) {
  const groups: TextSpan[][] = regions.map(() => []);
  const unmatched: TextSpan[] = [];
  const nests = bibliographies(regions);
  for (const span of spans) {
    let best = -1,
      score = 0.2;
    // Entries claim their lines before the box around them.
    for (const outer of [false, true]) {
      regions.forEach((region, i) => {
        if (nests.has(i) !== outer) return;
        const overlap =
          intersection(region.bounds, span.bounds) /
          (span.bounds.width * span.bounds.height || 1);
        if (overlap > score) {
          score = overlap;
          best = i;
        }
      });
      if (best >= 0) break;
    }
    // A span the entry boxes cut off, such as a final period, joins the entry
    // on its row in the same column; the outer box keeps the lines of entries
    // the model missed.
    const centre = span.bounds.y + span.bounds.height / 2;
    const row = nests.get(best)?.find((j) => {
      const { x, y, width, height } = regions[j].bounds;
      return (
        centre >= y &&
        centre <= y + height &&
        span.bounds.x + span.bounds.width > x &&
        span.bounds.x < x + width * 1.1
      );
    });
    if (row !== undefined) best = row;
    if (best < 0) unmatched.push(span);
    else groups[best].push(span);
  }
  return { groups, unmatched, nests };
}

function regionText(region: Region, group: TextSpan[]) {
  return region.label === "algorithm" ? joinLines(group) : joinSpans(group);
}

export function assignText(regions: Region[], spans: TextSpan[]) {
  const { groups, unmatched } = partitionText(regions, spans);
  return {
    texts: groups.map((group, i) => regionText(regions[i], group)),
    unmatched: joinSpans(unmatched),
  };
}
// The label an entry opens with: "[12]", "[BS+09]", "(12)", "12." or "12)".
const referenceMarker =
  /^(?:\[([^\]\s]{1,24})\]|\((\d{1,4})\)|(\d{1,4})[.)])(?=\s|$)/u;
const median = (values: number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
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
const sameLine = (a: TextSpan, b: TextSpan) =>
  Math.abs(a.bounds.y - b.bounds.y) <
  Math.min(a.bounds.height, b.bounds.height) * 0.45;
/**
 * Spans grouped into lines in reading order. Body-sized spans form the lines;
 * a smaller span (a subscript or superscript) joins the line its centre falls
 * in, so it stays after the character it belongs to instead of moving to the
 * end of the line.
 */
function readingLines(spans: TextSpan[]): TextSpan[][] {
  const heights = spans.map((s) => s.bounds.height).sort((a, b) => a - b);
  const body = heights[Math.floor(heights.length / 2)] ?? 0;
  const small = (s: TextSpan) => s.bounds.height < body * 0.85;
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
    const centre = span.bounds.y + span.bounds.height / 2;
    const line = lines.find(
      (l) =>
        centre >= l[0].bounds.y && centre <= l[0].bounds.y + l[0].bounds.height,
    );
    if (line) line.push(span);
    else lines.push([span]);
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
    const tokens = span.math ? span.text.trim().split(/\s+/) : [];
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
  const heights = lines
    .flat()
    .map((s) => s.bounds.height)
    .sort((a, b) => a - b);
  const body = heights[Math.floor(heights.length / 2)] ?? 0;
  const small = (s: TextSpan) => s.bounds.height < body * 0.85;
  const centre = (s: TextSpan) => s.bounds.y + s.bounds.height / 2;
  return lines
    .map((line) => {
      const base = line
        .filter((s) => !small(s))
        .map(centre)
        .sort((a, b) => a - b);
      if (!base.length) return spanText(line);
      const middle = base[Math.floor(base.length / 2)];
      let out = "";
      let sup = "",
        sub = "";
      for (const span of line) {
        let text = span.text.replace(/\s+/g, " ").trim();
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
function joinSpans(spans: TextSpan[]) {
  return spanText(readingLines(spans).flat());
}
function spanText(spans: TextSpan[]) {
  return spans
    .map((s) => s.text)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}
function joinLines(spans: TextSpan[], lines?: TextSpan[][]) {
  if (!spans.length) return "";
  lines ??= readingLines(spans);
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

export interface ReadingRegion extends Region {
  text: string;
  ocrLines?: TextSpan[];
  members?: number[];
  caption?: string;
  /** Block text with scripts marked for the translation model, if different. */
  mathText?: string;
}

function retainOcrLines(
  block: ReadingRegion,
  ordered: TextSpan[],
  ocr: ReadonlySet<TextSpan>,
) {
  for (const span of ordered) {
    if (ocr.has(span)) (block.ocrLines ??= []).push(span);
  }
}
const mainCaption =
  /^(?:[Ff]ig(?:ure|\.)?|[Tt]able|FIG(?:URE|\.)?|TABLE|[图表])\s*(?:\d+(?:\.\d+)*|[IVXLCDM]+)(?=[\s:.：]|$)/;
const tableCaption = /^(?:table|表)/i;

// A centered label such as "Table I" may be detected separately from its
// description. Use geometry, since V4 need not rank the two lines consecutively.
function mergeBareCaptions(regions: Region[], spans: TextSpan[]) {
  const { groups } = partitionText(regions, spans);
  const entries: ReadingRegion[] = regions.map((r, i) => ({
    ...r,
    text: regionText(r, groups[i]),
  }));
  const absorbed = new Set<ReadingRegion>();
  const discarded = new Set<TextSpan>();
  for (const [i, caption] of entries.entries()) {
    if (caption.label !== "figure_title" && caption.label !== "footnote")
      continue;
    const number = mainCaption.exec(caption.text);
    if (!number || !/^[.:：]?$/.test(caption.text.slice(number[0].length)))
      continue;
    const box = caption.bounds;
    const title = entries
      .filter((r) => {
        if (
          r.label !== "figure_title" ||
          !r.text ||
          mainCaption.test(r.text) ||
          absorbed.has(r)
        )
          return false;
        const gap = r.bounds.y - (box.y + box.height);
        return (
          gap >= -0.005 &&
          gap <= 0.015 &&
          horizontalOverlap(r.bounds, box) >=
            0.5 * Math.min(r.bounds.width, box.width)
        );
      })
      .sort((a, b) => a.bounds.y - b.bounds.y)[0];
    if (!title) {
      // Do not reintroduce bare labels as unmatched text or loose OCR lines
      // when assigning spans again after grouping the figures.
      groups[i].forEach((span) => discarded.add(span));
      absorbed.add(caption);
      continue;
    }
    caption.label = "figure_title";
    caption.bounds = union([box, title.bounds]);
    absorbed.add(title);
  }
  return {
    entries: entries.filter((r) => !absorbed.has(r)),
    spans: discarded.size ? spans.filter((s) => !discarded.has(s)) : spans,
  };
}

function isSubfigureLabel(label: Box, figure: Box, withCaption?: Box) {
  const area = label.width * label.height;
  if (area <= 0) return false;
  // Between the panels and the caption, or straddling the figure itself.
  if (withCaption && intersection(label, withCaption) > 0.8 * area) return true;
  if (intersection(label, figure) >= 0.3 * area) return true;
  // A narrow single line just above the figure, e.g. "(a)" or "(b)".
  const gap = figure.y - (label.y + label.height);
  return (
    gap >= -0.005 &&
    gap <= 0.015 &&
    label.x >= figure.x - 0.02 &&
    label.x + label.width <= figure.x + figure.width + 0.02 &&
    label.height <= 0.025 &&
    label.width < figure.width * 0.5
  );
}

function union(boxes: Box[]): Box {
  const x = Math.min(...boxes.map((b) => b.x)),
    y = Math.min(...boxes.map((b) => b.y));
  return {
    x,
    y,
    width: Math.max(...boxes.map((b) => b.x + b.width)) - x,
    height: Math.max(...boxes.map((b) => b.y + b.height)) - y,
  };
}
// Separated by at most a small gap, side by side or stacked.
function adjacent(a: Box, b: Box) {
  const gapX = Math.max(a.x, b.x) - Math.min(a.x + a.width, b.x + b.width),
    gapY = Math.max(a.y, b.y) - Math.min(a.y + a.height, b.y + b.height);
  return (gapX < 0 && gapY <= 0.04) || (gapY < 0 && gapX <= 0.04);
}
function gapBetween(a: Box, b: Box): Box {
  const span = (a0: number, a1: number, b0: number, b1: number) =>
    Math.max(a0, b0) > Math.min(a1, b1)
      ? [Math.min(a1, b1), Math.max(a0, b0)]
      : [Math.max(a0, b0), Math.min(a1, b1)];
  const [x0, x1] = span(a.x, a.x + a.width, b.x, b.x + b.width),
    [y0, y1] = span(a.y, a.y + a.height, b.y, b.y + b.height);
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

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
  bounds: Box;
  text: string;
}
const rowOverlap = (a: Box, b: Box) =>
  Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y) >=
  Math.min(a.height, b.height) * 0.5;
function attachFormulaNumbers<T extends ReadingRegion>(
  regions: T[],
  spans: TextSpan[],
): T[] {
  const formulas = regions.filter((r) => r.label === "display_formula");
  if (!formulas.length) return regions;
  const loose: NumberCandidate[] = readingLines(
    partitionText(regions, spans).unmatched,
  ).map((line) => ({
    label: "text",
    bounds: union(line.map((s) => s.bounds)),
    text: spanText(line),
  }));
  const items: NumberCandidate[] = [
    ...regions.filter((r) => !pageDecoration.includes(r.label)),
    ...loose,
  ];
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
  const claimed = new Map<NumberCandidate, T>();
  // Same row first, so a number beside one line of a split formula is not
  // taken by the line above it: the nearest block to its left must be a formula.
  for (const c of items.filter(numberLike)) {
    const b = c.bounds;
    const inside = formulas.find(
      (f) => intersection(f.bounds, b) >= b.width * b.height * 0.5,
    );
    if (inside) {
      claimed.set(c, inside);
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
          b.y - f.bounds.y - f.bounds.height < b.height,
      )
    )
      continue;
    claimed.set(c, left as T);
  }
  const heights = spans.map((s) => s.bounds.height).sort((a, b) => a - b);
  const line = heights[Math.floor(heights.length / 2)] ?? 0;
  // Every formula looks below as well: a short condition such as (i = 1, 2)
  // on its row must not stop it finding a number wrapped onto the next line.
  for (const f of formulas) {
    const fb = f.bounds,
      bottom = fb.y + fb.height,
      centre = fb.x + fb.width / 2;
    const below = items.filter(
      (c) =>
        c !== f &&
        !claimed.has(c) &&
        c.bounds.y >= bottom - line * 0.3 &&
        c.bounds.y <= bottom + line * 1.5,
    );
    // Another formula or prose directly below: the number is not wrapped.
    if (
      below.some(
        (c) =>
          !numberLike(c) &&
          Math.min(c.bounds.x + c.bounds.width, fb.x + fb.width) >
            Math.max(c.bounds.x, fb.x),
      )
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
    if (number) claimed.set(number, f);
  }
  if (!claimed.size) return regions;
  const grown = new Map<T, Box[]>();
  for (const [number, f] of claimed)
    grown.set(f, [...(grown.get(f) ?? [f.bounds]), number.bounds]);
  return regions
    .filter((r) => !claimed.has(r))
    .map((r) => {
      const boxes = grown.get(r);
      return boxes ? { ...r, bounds: union(boxes) } : r;
    });
}
// Inline symbols remain in their paragraph. Group panels only when a nearby
// numbered caption provides evidence that they belong to one figure; panels
// stacked above the caption join through their adjacent grouped neighbours.
export function readingRegions(
  raw: Region[],
  rawSpans: TextSpan[],
  ocr?: ReadonlySet<TextSpan>,
) {
  const regions = raw.filter((r) => r.label !== "inline_formula");
  const { entries, spans } = mergeBareCaptions(regions, rawSpans);
  const captions = entries.filter(
    (r) => r.label === "figure_title" && mainCaption.test(r.text),
  );
  // A continuation lies in a different column on the same row. Reserve
  // those titles before assigning subfigure labels to any of the panels.
  const titles = entries.filter(
    (r) => r.label === "figure_title" && !mainCaption.test(r.text),
  );
  const continuations = new Set<ReadingRegion>();
  const extent = new Map<ReadingRegion, Box>();
  for (const c of captions) {
    const columns = titles.filter(
      (r) =>
        r.bounds.y >= c.bounds.y - 0.005 &&
        r.bounds.y <= c.bounds.y + 0.015 &&
        horizontalOverlap(r.bounds, c.bounds) <= 0.01,
    );
    columns.forEach((r) => continuations.add(r));
    extent.set(c, union([c.bounds, ...columns.map((r) => r.bounds)]));
  }
  const tolerance = (c: ReadingRegion) => Math.min(0.12, c.bounds.width / 4);
  // Prose or another numbered caption separates figures.
  const separators = entries.filter(
    (r) =>
      r.label === "text" ||
      r.label === "paragraph_title" ||
      mainCaption.test(r.text),
  );
  const owner = new Map<ReadingRegion, ReadingRegion>();
  for (const asset of entries.filter((r) =>
    ["chart", "image", "table"].includes(r.label),
  )) {
    const b = asset.bounds;
    const eligible = captions
      .filter((c) => {
        if ((asset.label === "table") !== tableCaption.test(c.text))
          return false;
        const cb = c.bounds;
        const gap =
          asset.label === "table"
            ? Math.min(
                Math.abs(cb.y - b.y - b.height),
                Math.abs(b.y - cb.y - cb.height),
              )
            : cb.y - b.y - b.height;
        const center = b.x + b.width / 2,
          x = asset.label === "table" ? cb : extent.get(c)!;
        if (
          gap < -0.01 ||
          gap > 0.12 ||
          center < x.x - tolerance(c) ||
          center > x.x + x.width + tolerance(c)
        )
          return false;
        // Do not combine across intervening prose or another numbered caption.
        return !separators.some(
          (r) =>
            r !== asset &&
            r !== c &&
            r.bounds.y > b.y + b.height &&
            r.bounds.y + r.bounds.height < cb.y &&
            center >= r.bounds.x &&
            center <= r.bounds.x + r.bounds.width,
        );
      })
      .sort(
        (a, z) =>
          Math.abs(a.bounds.y - b.y - b.height) -
          Math.abs(z.bounds.y - b.y - b.height),
      );
    const caption = eligible[0];
    if (caption) owner.set(asset, caption);
  }
  const panels = entries.filter((r) => isPanel(r.label));
  for (let changed = true; changed;) {
    changed = false;
    for (const asset of panels) {
      if (owner.has(asset)) continue;
      const b = asset.bounds,
        center = b.x + b.width / 2;
      const candidates = new Set(
        [...owner]
          .filter(([member, c]) => {
            const x = extent.get(c)!;
            return (
              isPanel(member.label) &&
              b.y + b.height <= c.bounds.y + 0.01 &&
              center >= x.x - tolerance(c) &&
              center <= x.x + x.width + tolerance(c) &&
              adjacent(b, member.bounds) &&
              !separators.some(
                (r) => intersection(r.bounds, gapBetween(b, member.bounds)) > 0,
              )
            );
          })
          .map(([, c]) => c),
      );
      if (candidates.size !== 1) continue;
      owner.set(asset, [...candidates][0]);
      changed = true;
    }
  }
  const groups = new Map<ReadingRegion, ReadingRegion[]>();
  for (const [asset, caption] of [...owner].sort(
    ([a], [b]) => a.order - b.order,
  ))
    groups.set(caption, [...(groups.get(caption) ?? []), asset]);
  const consumed = new Set<ReadingRegion>();
  const merged: (ReadingRegion & { members: number[] })[] = [];
  const panelLabels = titles.filter((r) => !continuations.has(r));
  function mergeAssets(assets: ReadingRegion[], caption?: ReadingRegion) {
    const figure = union(assets.map((a) => a.bounds));
    const withCaption = caption && union([caption.bounds, figure]);
    // A table can enclose a caption continuation. Only images and charts
    // have panel labels, including when the legend is on another page.
    const parts = isPanel(assets[0].label)
      ? panelLabels.filter(
          (r) =>
            !consumed.has(r) && isSubfigureLabel(r.bounds, figure, withCaption),
        )
      : [];
    if (!caption && !parts.length) return;
    const members = [...assets, ...parts];
    members.forEach((r) => consumed.add(r));
    merged.push({
      ...assets[0],
      bounds: parts.length
        ? union([figure, ...parts.map((r) => r.bounds)])
        : figure,
      order: Math.min(...members.map((r) => r.order)),
      confidence: Math.min(...members.map((r) => r.confidence)),
      members: members.map((r) => r.order),
    });
  }
  for (const [caption, assets] of groups) mergeAssets(assets, caption);
  for (const panel of panels) {
    if (!owner.has(panel) && panel.confidence >= minimumConfidence)
      mergeAssets([panel]);
  }
  const composed = attachFormulaNumbers(
    orderPageBlocks(
      [
        ...entries.filter(
          (r) =>
            !consumed.has(r) &&
            !(isPanel(r.label) && r.confidence < minimumConfidence),
        ),
        ...merged,
      ].sort((a, b) => a.order - b.order),
    ),
    spans,
  );
  const final = partitionText(composed, spans);
  const pieces = composed.map((region, i): ReadingRegion[] => {
    const group = final.groups[i];
    if (!group.length) return [{ ...region, text: "" }];
    const lines = readingLines(group);
    // Assign spans before splitting so competing regions cannot claim a row twice.
    if (region.label === "content") {
      const split = lines.length > 1;
      return lines.map((line) => {
        const text = spanText(line);
        const block: ReadingRegion = {
          ...region,
          bounds: split
            ? union(line.map((span) => span.bounds))
            : region.bounds,
          text,
        };
        const mathText = scriptText([line]);
        if (mathText !== text) block.mathText = mathText;
        if (ocr) retainOcrLines(block, line, ocr);
        return block;
      });
    }
    if (region.label === "reference" || region.label === "reference_content") {
      const entries = referenceEntries(lines);
      return entries.map((entry) => {
        const ordered = entry.flat();
        // Every piece is one entry; an outer bibliography box may keep only
        // the lines its entries missed.
        const block: ReadingRegion = {
          ...region,
          label: "reference_content",
          bounds:
            entries.length > 1 || region.label === "reference"
              ? union(ordered.map((span) => span.bounds))
              : region.bounds,
          text: spanText(ordered),
        };
        const mathText = scriptText(entry);
        if (mathText !== block.text) block.mathText = mathText;
        if (ocr) retainOcrLines(block, ordered, ocr);
        return block;
      });
    }
    if (region.label === "algorithm") {
      const block: ReadingRegion = { ...region, text: joinLines(group, lines) };
      if (ocr) retainOcrLines(block, lines.flat(), ocr);
      return [block];
    }
    const ordered = lines.flat();
    const block: ReadingRegion = { ...region, text: spanText(ordered) };
    const mathText = scriptText(lines);
    if (mathText !== block.text) block.mathText = mathText;
    if (ocr) retainOcrLines(block, ordered, ocr);
    return [block];
  });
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
    for (const i of members) pieces[i] = [];
    pieces[Math.min(...inner)] = entries;
  }
  const blocks = pieces.flat();
  if (!ocr || !final.unmatched.length)
    return { blocks, unmatched: joinSpans(final.unmatched) };

  // Give unassigned OCR lines real text blocks without renumbering composed
  // blocks or repeating the same text in the unmatched Markdown section.
  const native: TextSpan[] = [];
  for (const line of readingLines(final.unmatched).flat()) {
    if (!ocr.has(line)) {
      native.push(line);
      continue;
    }
    const text = line.text.replace(/\s+/g, " ").trim();
    if (!text) continue;
    blocks.push({
      label: "text",
      confidence: 0,
      order: blocks.length,
      bounds: line.bounds,
      text,
      ocrLines: [line],
    });
  }
  return { blocks, unmatched: spanText(native) };
}
