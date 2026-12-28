import type { PDFBlock } from "@neoread/core";
import type { RendererProps } from "./registry";

const marker =
  /\[(\d{1,3}|[A-Za-z][A-Za-z+-]{0,15}\d{2,4}[a-z]?)\]|\((\d{1,3})\)|(\d{1,3})\.(?=\s+[\p{L}"“‘'])/gu;

function clean(text: string) {
  return text
    .trim()
    .replace(/([A-Za-z])(?:-\s+|\u00ad\s*)(?=[a-z])/g, "$1")
    .replace(/\s+([,.;:!?])/g, "$1");
}

/** Infer a list only from a leading marker. Issue numbers, page ranges and
 * years inside a citation cannot start a second numbering scheme. */
export function referenceEntries(raw: string) {
  const text = raw.trim();
  const entries: { marker: string; label?: string; text: string }[] = [];
  let start = 0;
  let format: string | undefined;
  for (const match of text.matchAll(marker)) {
    const at = match.index;
    const previous = entries.at(-1);
    if (!previous && at !== 0) break;
    const label = match[1] ?? match[2] ?? match[3];
    const style = match[1] ? "bracket" : match[2] ? "paren" : "dot";
    format ??= style;
    if (style !== format) continue;
    if (previous) {
      if (!/[\s.。;]$/.test(text[at - 1])) continue;
      if (style === "bracket" && /[.,;:。]/.test(text[at + match[0].length]))
        continue;
      // Bare and parenthesized numbers also appear in volume/page metadata.
      // Only accept the next ordinal at a sentence or line boundary.
      if (style !== "bracket") {
        if (Number(label) !== Number(previous.label) + 1) continue;
        const before = text.slice(start, at);
        if (
          !/(?:[.。;]|\n)\s*$/.test(before) ||
          /\b(?:pp?|vol|no)\.\s*$/i.test(before)
        )
          continue;
      }
      previous.text = clean(text.slice(start, at));
    }
    entries.push({ marker: match[0], label, text: "" });
    start = at + match[0].length;
  }
  const last = entries.at(-1);
  if (last) last.text = clean(text.slice(start));
  else if (text) entries.push({ marker: "", text: clean(text) });
  return entries;
}

// A merged bibliography is one scroll row. Measure only on a citation
// click, and never guess between duplicate numbers (e.g. different chapters).
export function referenceTarget(
  pane: HTMLElement | null,
  label: string,
  blocks: Map<string, PDFBlock>,
) {
  if (!pane || !/^\d+$/.test(label)) return;
  const matches = pane.querySelectorAll<HTMLElement>(
    `li[data-reference-number="${label}"]`,
  );
  if (matches.length !== 1) return;
  const entry = matches[0];
  const row = entry.closest<HTMLElement>("section[data-reader-row]");
  const block = row && blocks.get(row.dataset.readerRow!);
  if (!row || !block) return;
  const box = row.getBoundingClientRect();
  const fraction = box.height
    ? (entry.getBoundingClientRect().top - box.top) / box.height
    : 0;
  return {
    entry,
    location: {
      type: "pdf" as const,
      page: block.page,
      x: block.bounds.x,
      y: block.bounds.y + block.bounds.height * fraction,
      reflowBlockId: block.id,
    },
  };
}

export function References({ block, image }: RendererProps) {
  if (image) return image;
  const entries = referenceEntries(block.text);
  if (!entries.length) return null;
  return (
    <ol className="translation-references">
      {entries.map((entry, i) => (
        <li key={i} data-reference-number={entry.label}>
          <span className="reference-marker">{entry.marker}</span>
          <span>{entry.text}</span>
        </li>
      ))}
    </ol>
  );
}
