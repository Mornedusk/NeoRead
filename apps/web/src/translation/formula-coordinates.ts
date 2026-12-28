import { textOffset } from "./dom-ranges";

// Persist UTF-16 positions in a projection where each formula is one TeX token.
// Never count KaTeX accessibility markup or the worker's pending placeholder.
export function formulaCoordinates(root: HTMLElement) {
  const raw = root.textContent ?? "";
  const tokens: { start: number; end: number; from: number; to: number }[] = [];
  let text = "",
    cursor = 0;
  for (const node of root.querySelectorAll<HTMLElement>("[data-tex]")) {
    const range = document.createRange();
    range.selectNode(node);
    const start = textOffset(root, range);
    const end = start + (node.textContent?.length ?? 0);
    const delimiter = node.classList.contains("display") ? "$$" : "$";
    text += raw.slice(cursor, start);
    const from = text.length;
    text += delimiter + node.dataset.tex + delimiter;
    tokens.push({ start, end, from, to: text.length });
    cursor = end;
  }
  text += raw.slice(cursor);
  function offset(value: number, right: boolean, inverse: boolean) {
    let shift = 0;
    for (const token of tokens) {
      const [a, b, c, d] = inverse
        ? [token.from, token.to, token.start, token.end]
        : [token.start, token.end, token.from, token.to];
      if (value <= a) break;
      if (value < b) return right ? d : c;
      shift = d - b;
    }
    return value + shift;
  }
  return {
    text,
    project(range: Range) {
      const rawStart = textOffset(root, range);
      const start = offset(rawStart, false, false),
        end = offset(rawStart + range.toString().length, true, false);
      return { start, end, quote: text.slice(start, end).trim() };
    },
    restore(start: number, end: number) {
      return [offset(start, false, true), offset(end, true, true)] as const;
    },
  };
}
