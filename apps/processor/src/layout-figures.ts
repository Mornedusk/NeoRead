import {
  figureRelation,
  horizontalOverlap,
  intersection,
  isProse,
  mainCaption,
  mergeBounds,
  relation,
  tableCaption,
  union,
  type Box,
} from "@neoread/core/pdf";
import {
  isPanel,
  minimumConfidence,
  type Region,
  type TextSpan,
} from "./layout-regions";
import { joinSpans } from "./layout-text";
import { orderPageBlocks } from "./reading-order";

interface Entry extends Region {
  source: number;
  text: string;
  members?: number[];
}

const separates = (r: Entry) => isProse(r.label) || mainCaption.test(r.text);

// A centered label such as "Table I" may be detected separately from its
// description. Use geometry, since V4 need not rank the two lines consecutively.
function mergeBareCaptions(regions: Region[], groups: TextSpan[][]) {
  const entries: Entry[] = regions.map((r, source) => ({
    ...r,
    source,
    // Prose is always a separator, so it needs no provisional line ordering.
    text: isProse(r.label) ? "" : joinSpans(groups[source]),
  }));
  const absorbed = new Set<Entry>();
  const discarded = new Set<TextSpan>();
  const separators = entries.filter(separates);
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
        const gap = relation(box, r.bounds).below;
        return (
          gap >= -0.005 &&
          gap <= 0.015 &&
          horizontalOverlap(r.bounds, box) >=
            0.5 * Math.min(r.bounds.width, box.width)
        );
      })
      .sort((a, b) => a.bounds.y - b.bounds.y)[0];
    const bounds = title && mergeBounds([caption, title], separators);
    if (!title || !bounds) {
      // Do not reintroduce bare labels as unmatched text
      // when assigning spans again after grouping the figures.
      groups[i].forEach((span) => discarded.add(span));
      absorbed.add(caption);
      continue;
    }
    caption.label = "figure_title";
    caption.bounds = bounds;
    absorbed.add(title);
  }
  return {
    entries: entries.filter((r) => !absorbed.has(r)),
    discarded,
  };
}

function isSubfigureLabel(label: Box, figure: Box, withCaption?: Box) {
  const area = label.width * label.height;
  if (area <= 0) return false;
  // Between the panels and the caption, or straddling the figure itself.
  if (withCaption && intersection(label, withCaption) > 0.8 * area) return true;
  if (intersection(label, figure) >= 0.3 * area) return true;
  // A narrow single line just above the figure, e.g. "(a)" or "(b)".
  const gap = relation(label, figure).below;
  return (
    gap >= -0.005 &&
    gap <= 0.015 &&
    label.x >= figure.x - 0.02 &&
    label.x + label.width <= figure.x + figure.width + 0.02 &&
    label.height <= 0.025 &&
    label.width < figure.width * 0.5
  );
}

function captionGroups(entries: Entry[], separators: Entry[]) {
  const captions = entries.filter(
    (r) => r.label === "figure_title" && mainCaption.test(r.text),
  );
  // A continuation lies in a different column on the same row. Reserve
  // those titles before assigning subfigure labels to any of the panels.
  const titles = entries.filter(
    (r) => r.label === "figure_title" && !mainCaption.test(r.text),
  );
  const continuations = new Set<Entry>();
  const extent = new Map<Entry, Box>();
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

  // The nearest direct link fixes a caption's direction. A stacked group
  // stays in its column(s); a side group grows along the same row only.
  const sides = new Map<Entry, ReturnType<typeof figureRelation>["side"]>();
  function candidate(asset: Entry, caption: Entry, via?: Entry) {
    const table = asset.label === "table";
    if (table !== tableCaption.test(caption.text)) return;
    const b = asset.bounds,
      cb = caption.bounds;
    const direct = figureRelation(b, cb);
    const { side } = direct;
    if (via && sides.get(caption) !== side) return;
    let toCaption: ReturnType<typeof relation> = direct;
    if (side) {
      if (table || (!via && -direct.dy < Math.min(b.height, cb.height) / 2))
        return;
    } else {
      const lane = table ? cb : extent.get(caption)!;
      const tolerance = Math.min(0.12, cb.width / 4);
      const center = b.x + b.width / 2;
      if (
        center < lane.x - tolerance ||
        center > lane.x + lane.width + tolerance
      )
        return;
      if (!table && direct.below < -0.01) return;
      if (lane !== cb)
        toCaption = relation(b, { ...cb, x: lane.x, width: lane.width });
    }
    const link = via ? relation(b, via.bounds) : toCaption;
    if (via) {
      if (!(side ? link.rowAdjacent : link.adjacent)) return;
    } else if (link.distance > 0.12) return;
    if (
      separators.some(
        (r) =>
          r !== asset &&
          r !== caption &&
          r !== via &&
          (link.blockedBy(r.bounds) || (via && toCaption.blockedBy(r.bounds))),
      )
    )
      return;
    return { asset, caption, side, distance: toCaption.distance };
  }

  const owner = new Map<Entry, Entry>();
  const panels = entries.filter((r) => isPanel(r.label));
  const links = entries
    .filter((r) => isPanel(r.label) || r.label === "table")
    .flatMap((asset) => captions.flatMap((c) => candidate(asset, c) ?? []))
    .sort((a, b) => a.distance - b.distance);
  for (const { asset, caption, side } of links) {
    if (owner.has(asset) || (sides.has(caption) && sides.get(caption) !== side))
      continue;
    sides.set(caption, side);
    owner.set(asset, caption);
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const asset of panels) {
      if (owner.has(asset)) continue;
      const candidates = new Set<Entry>();
      for (const [member, caption] of owner) {
        if (isPanel(member.label) && candidate(asset, caption, member))
          candidates.add(caption);
      }
      if (candidates.size !== 1) continue;
      owner.set(asset, [...candidates][0]);
      changed = true;
    }
  }
  const groups = new Map<Entry, Entry[]>();
  for (const [asset, caption] of [...owner].sort(
    ([a], [b]) => a.order - b.order,
  ))
    groups.set(caption, [...(groups.get(caption) ?? []), asset]);
  return {
    groups,
    sides,
    panels,
    panelLabels: titles.filter((r) => !continuations.has(r)),
  };
}

export function groupFigures(regions: Region[], initial: TextSpan[][]) {
  const { entries, discarded } = mergeBareCaptions(regions, initial);
  const separators = entries.filter(separates);
  const { groups, sides, panels, panelLabels } = captionGroups(
    entries,
    separators,
  );
  const consumed = new Set<Entry>();
  const merged: Entry[][] = [];
  function mergeAssets(assets: Entry[], caption?: Entry) {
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
    const bounds = mergeBounds(members, separators);
    if (!bounds) return;
    members.forEach((r) => consumed.add(r));
    const crop = {
      ...assets[0],
      bounds,
      order: Math.min(...members.map((r) => r.order)),
      confidence: Math.min(...members.map((r) => r.confidence)),
      members: members.map((r) => r.order),
    };
    if (caption && sides.get(caption)) {
      consumed.add(caption);
      merged.push([crop, caption]);
    } else merged.push([crop]);
  }
  for (const [caption, assets] of groups) mergeAssets(assets, caption);
  for (const panel of panels) {
    if (!consumed.has(panel) && panel.confidence >= minimumConfidence)
      mergeAssets([panel]);
  }
  for (const r of entries) {
    if (
      !consumed.has(r) &&
      !(isPanel(r.label) && r.confidence < minimumConfidence)
    )
      merged.push([r]);
  }
  // Both columns constrain a side figure's reading order. Keep its caption
  // separate for text assignment and never include it in the image crop.
  const units = merged
    .map((parts) => ({
      parts,
      order: Math.min(...parts.map((p) => p.order)),
      bounds: union(parts.map((p) => p.bounds)),
    }))
    .sort((a, b) => a.order - b.order);
  return { discarded, entries: orderPageBlocks(units).flatMap((u) => u.parts) };
}
