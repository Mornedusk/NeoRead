import { attachFormulaNumbers } from "./formula-numbers";
import { groupFigures } from "./layout-figures";
import {
  bibliographies,
  partitionText,
  type Region,
  type TextSpan,
} from "./layout-regions";
import { cleanTextSpans, fixedText, readingBlocks } from "./layout-text";
import { orderPageBlocks } from "./reading-order";

export { intersection, type Box } from "./layout-geometry";
export {
  decodeRegions,
  defaultPanelConfidence,
  isAsset,
  labels,
  type Region,
  type ReadingRegion,
  type TextSpan,
} from "./layout-regions";

export function assignText(regions: Region[], spans: TextSpan[]) {
  const { fields, unmatched } = fixedText(regions, spans);
  return { texts: fields.map((f) => f.text), unmatched };
}

export function readingRegions(raw: Region[], input: TextSpan[]) {
  // Inline symbols belong to their paragraph. The first assignment identifies
  // captions and keeps deliberately discarded labels separate from loose text.
  const regions = raw.filter((r) => r.label !== "inline_formula");
  const rawSpans = cleanTextSpans(input);
  const initial = partitionText(regions, rawSpans);
  const { entries, discarded } = groupFigures(regions, initial.groups);
  const spans = discarded.size
    ? rawSpans.filter((s) => !discarded.has(s))
    : rawSpans;
  const ordered = orderPageBlocks(entries);
  const grouped = ordered.map(
    ({ source: _source, text: _text, ...region }) => region,
  );

  // Reordering and singleton membership leave ownership unchanged. Only a
  // changed set of boxes warrants another overlap pass.
  const unchanged =
    ordered.length === regions.length &&
    ordered.every((r) => r.bounds === regions[r.source].bounds);
  const assigned = unchanged
    ? {
        groups: ordered.map((r) => initial.groups[r.source]),
        unmatched: initial.unmatched,
        nests: initial.nests.size ? bibliographies(grouped) : initial.nests,
      }
    : partitionText(grouped, spans);
  const composed = attachFormulaNumbers(grouped, assigned, spans);
  return readingBlocks(
    composed,
    composed === grouped ? assigned : partitionText(composed, spans),
  );
}
