import {
  clearFormulaMarks,
  formulaHighlightRules,
  markFormulas,
} from "./formula-highlight";
import type { ReadingMarkIndex, MarkData } from "./reading-mark-index";
export function readingHighlights(
  host: HTMLElement,
  prefix: string,
  index: ReadingMarkIndex,
) {
  const registry = CSS.highlights;
  // Rules apply only inside this reader: global ::highlight() rules cost
  // every element in the app a pseudo-style per name on each recalc.
  host.dataset.readingMarks = prefix;
  const scope = `[data-reading-marks="${prefix}"]`;
  const style = document.createElement("style");
  document.head.append(style);
  let painted = new Map<string, Range[]>();
  const searchName = prefix + "-search";
  return {
    paint(data: MarkData) {
      index.update(data);
      const marks = index.marks;
      const groups = new Map<string, Range[]>();
      const rules: string[] = [];
      for (const mark of marks) {
        const color = /^#[\da-f]{6}$/i.test(mark.annotation.color)
          ? mark.annotation.color.toLowerCase()
          : "#e6b94c";
        const kind =
          mark.annotation.kind === "underline" ? "underline" : "highlight";
        const name = `${prefix}-${kind}-${color.slice(1)}`;
        if (!groups.has(name)) {
          groups.set(name, []);
          rules.push(
            `${scope}::highlight(${name}), ${scope} ::highlight(${name}) { ${kind === "underline" ? `text-decoration: underline 2px ${color};` : `background-color: ${color}66;`} }`,
          );
          rules.push(
            `${scope} .textLayer ::highlight(${name}) { color: transparent; }`,
          );
          rules.push(
            ...formulaHighlightRules(
              name,
              kind === "underline"
                ? { underline: color }
                : { background: `${color}66` },
              scope,
            ),
          );
        }
        groups.get(name)!.push(mark.range);
      }
      rules.push(
        `${scope}::highlight(${searchName}), ${scope} ::highlight(${searchName}) { background-color: color-mix(in srgb, var(--primary) 25%, transparent); }`,
        `${scope} .textLayer ::highlight(${searchName}) { color: transparent; }`,
        ...formulaHighlightRules(
          searchName,
          { background: "color-mix(in srgb, var(--primary) 25%, transparent)" },
          scope,
        ),
      );
      const css = rules.join("\n");
      if (style.textContent !== css) style.textContent = css;
      const search = index.search(data);
      if (search.length) groups.set(searchName, search);
      // A streamed paragraph elsewhere need not replace existing CSS
      // Highlights or traverse their formula trees.
      for (const name of painted.keys()) {
        if (groups.has(name)) continue;
        registry.delete(name);
        markFormulas(host, name, []);
      }
      for (const [name, ranges] of groups) {
        const previous = painted.get(name);
        if (
          previous?.length === ranges.length &&
          ranges.every((range, i) => previous[i] === range)
        )
          continue;
        const highlight = new Highlight(...ranges);
        highlight.priority = name === searchName ? 2 : 1;
        registry.set(name, highlight);
        markFormulas(host, name, ranges);
      }
      painted = groups;
    },
    destroy() {
      for (const name of painted.keys()) registry.delete(name);
      clearFormulaMarks(host, prefix);
      style.remove();
      delete host.dataset.readingMarks;
    },
  };
}
