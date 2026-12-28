import type { PDFBlock } from "@neoread/core";
import {
  figureIdentifier,
  figureRelation,
  intersection,
  isProse,
  mainCaption,
  mergeBounds,
  relation,
  tableCaption,
} from "@neoread/core/pdf";

const pattern = new RegExp(
  String.raw`${figureIdentifier}(?:\s*\([a-z]\)|[a-z])?(?![\w.]*\d|[a-z])`,
  "gi",
);
const identifier = (match: RegExpMatchArray) =>
  match[1] ?? match[2] ?? match[3];
function normalize(value: string) {
  if (/^[s\d]/i.test(value))
    return value.toLowerCase().replace(/^0+(?=\d)/, "");
  const digits = "零一二三四五六七八九";
  let total = 0,
    digit = 0;
  for (const char of value.replaceAll("〇", "零").replaceAll("两", "二")) {
    if (char === "十" || char === "百") {
      total += (digit || 1) * (char === "十" ? 10 : 100);
      digit = 0;
    } else digit = digits.indexOf(char);
  }
  return String(total + digit);
}
export function figureReferences(text: string) {
  return Array.from(text.matchAll(pattern), (match) => ({
    index: match.index,
    text: match[0],
    label: normalize(identifier(match)),
  }));
}
const isFigure = (block: PDFBlock) =>
  ["image", "chart", "figure"].includes(block.label);
const isCaption = (block: PDFBlock) =>
  ["figure_title", "figure_caption", "caption"].includes(block.label);

function placement(block: PDFBlock, caption: PDFBlock, separators: PDFBlock[]) {
  const a = block.bounds,
    b = caption.bounds;
  const link = figureRelation(a, b);
  if (!link.side && link.dx >= 0) return;
  if (separators.some((s) => s !== caption && link.blockedBy(s.bounds))) return;
  const above = Math.abs(link.below),
    below = Math.abs(a.y - b.y - b.height);
  return {
    block,
    side: link.side,
    direction: link.side ?? (above < below ? "above" : "below"),
    distance: link.side ? link.distance : Math.min(above, below),
  };
}

// Older manifests may contain a full figure and its individual panels, or
// just the panels. Prefer a single enclosing crop, otherwise the row's start.
function primaryPanel(panels: PDFBlock[]) {
  const area = ({ bounds: b }: PDFBlock) => b.width * b.height;
  const outer = panels.filter((a) =>
    panels.every((b) => intersection(a.bounds, b.bounds) >= 0.9 * area(b)),
  );
  if (outer.length) return outer.length === 1 ? outer[0] : undefined;
  return panels.sort((a, b) => a.bounds.x - b.bounds.x)[0];
}

/** Only captions establish figure numbers; mentions in body text are not targets. */
export function figureTarget(blocks: PDFBlock[], label: string) {
  const number = normalize(label);
  const matches = (value: string) => {
    const title = mainCaption.exec(value.trim());
    const id = title && identifier(title);
    return id && normalize(id) === number;
  };
  const direct = blocks.filter(
    (block) => isFigure(block) && matches(block.caption || block.text),
  );
  if (direct.length) return direct.length === 1 ? direct[0] : undefined;
  const captions = blocks.filter(
    (block) => isCaption(block) && matches(block.text),
  );
  if (captions.length !== 1) return;
  const caption = captions[0];
  const page = blocks.filter((b) => b.page === caption.page);
  const titles = page.filter(
    (b) => isCaption(b) && mainCaption.test(b.text.trim()),
  );
  const separators = [...titles, ...page.filter((b) => isProse(b.label))];
  const others = titles.filter(
    (b) => b !== caption && !tableCaption.test(b.text.trim()),
  );
  const candidates = page
    .filter(
      (b) => isFigure(b) && !mainCaption.test((b.caption || b.text).trim()),
    )
    .flatMap((b) => placement(b, caption, separators) ?? [])
    .filter(
      (p) =>
        !others.some((other) => {
          const rival = placement(p.block, other, separators);
          return rival && rival.distance < 0.15 && rival.distance <= p.distance;
        }),
    )
    .sort((a, b) => a.distance - b.distance);
  const nearest = candidates[0];
  if (!nearest || nearest.distance >= 0.15) return;

  // Equidistant crops are only unambiguous within a contiguous panel row.
  // A side caption may reach the far end through the intervening panels.
  const tied = candidates.filter(
    (p) => p.distance - nearest.distance < 0.005 && p.distance < 0.15,
  );
  const pool = (nearest.side ? candidates : tied).filter(
    (p) => p.direction === nearest.direction,
  );
  const row = new Set([nearest.block]);
  for (const member of row) {
    for (const { block } of pool) {
      if (row.has(block)) continue;
      const link = relation(member.bounds, block.bounds);
      if (link.rowAdjacent && !separators.some((s) => link.blockedBy(s.bounds)))
        row.add(block);
    }
  }
  if (tied.some((p) => !row.has(p.block))) return;
  const panels = [...row];
  if (mergeBounds(panels, separators)) return primaryPanel(panels);
}
