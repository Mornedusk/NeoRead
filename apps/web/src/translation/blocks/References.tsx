import type { PDFBlock } from "@neoread/core";
import type { RendererProps } from "./registry";
import { referenceEntries } from "../../readers/reference-entries";
import { markdownSource } from "../../chat/markdown-syntax";
import { ReadingMarkdown } from "./Sentences";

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
  const entries = referenceEntries(block.mathText ?? block.text);
  if (!entries.length) return null;
  return (
    <ol className="translation-references">
      {entries.map((entry, i) => (
        <li key={i} data-reference-number={entry.label}>
          <span className="reference-marker">{entry.marker}</span>
          {markdownSource.test(entry.text) ? (
            <ReadingMarkdown content={entry.text} />
          ) : (
            <span>{entry.text}</span>
          )}
        </li>
      ))}
    </ol>
  );
}
