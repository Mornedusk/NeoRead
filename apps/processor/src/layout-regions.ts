import {
  intersection,
  isPDFDelimiterAssembly,
  isProse,
  relation,
  type Box,
} from "@neoread/core/pdf";
import { readingRanks } from "./d2ro";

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
export interface Region {
  label: string;
  confidence: number;
  order: number;
  bounds: Box;
}
export interface TextSpan {
  text: string;
  bounds: Box;
  /** Font size in page-height units when the glyph covers less than a full em. */
  em?: number;
  /** PDF text origin and horizontal em, normalized on their respective axes. */
  baseline?: number;
  emWidth?: number;
  /** Geometry in the baseline frame for non-horizontal PDF text. */
  rotated?: { angle: number; bounds: Box; baseline: number };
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

// Keep page furniture, contents, citations and equation numbers native even
// when the model detects an inline formula over their raised numbering.
export const isVisualMathText = (label: string) =>
  isProse(label) ||
  ["figure_title", "footnote", "vision_footnote", "aside_text"].includes(label);

export interface ReadingRegion extends Region {
  ocr?: true;
  cropBounds?: Box;
  text: string;
  members?: number[];
  caption?: string;
}
export const minimumConfidence = 0.5;
// Dense plots, embeddings and structures often score below the general
// threshold. readingRegions keeps such panels only inside a captioned figure.
// The reading settings adjust the panel threshold within 0.2–0.5.
export const defaultPanelConfidence = 0.25;
export const isPanel = (label: string) =>
  label === "chart" || label === "image";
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
export function bibliographies(regions: Pick<Region, "label" | "bounds">[]) {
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
export interface TextPartition {
  groups: TextSpan[][];
  unmatched: TextSpan[];
  nests: Map<number, number[]>;
}

// PDF.js gives non-advancing combining glyphs a real origin but zero
// width. Their coverage is the fraction of the vertical segment in the box.
export function spanCoverage(region: Box, span: Box) {
  if (!span.height) return 0;
  if (span.width)
    return intersection(region, span) / (span.width * span.height);
  if (span.x < region.x || span.x >= region.x + region.width) return 0;
  return Math.max(0, -relation(region, span).dy) / span.height;
}

// Delimiter pieces belong only to formulas. A tight crop can cut through
// the last piece or miss it by a fraction of its height.
function delimiterScore(region: Pick<Region, "label" | "bounds">, span: Box) {
  if (region.label !== "display_formula" && region.label !== "inline_formula")
    return -Infinity;
  const { dx, dy } = relation(region.bounds, span);
  if (dx > 0 || dy > span.height * 0.25) return -Infinity;
  return dy > 0 ? -dy : spanCoverage(region.bounds, span);
}

// Each span belongs to at most one region. Unmatched spans are retained separately.
export function partitionText(
  regions: Pick<Region, "label" | "bounds">[],
  spans: TextSpan[],
): TextPartition {
  const groups: TextSpan[][] = regions.map(() => []);
  const unmatched: TextSpan[] = [];
  const nests = bibliographies(regions);
  for (const span of spans) {
    const assembly = isPDFDelimiterAssembly(span.text);
    let best = -1,
      score = assembly ? -Infinity : 0.2;
    // Entries claim their lines before the box around them.
    for (const outer of [false, true]) {
      regions.forEach((region, i) => {
        if (nests.has(i) !== outer) return;
        const overlap = assembly
          ? delimiterScore(region, span.bounds)
          : spanCoverage(region.bounds, span.bounds);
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
