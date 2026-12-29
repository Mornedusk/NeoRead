// Every offset is a UTF-16 boundary in selectable text. Formulas are opaque
// from first render through KaTeX hydration. Controls split painted ranges.
export function blockTextCoordinates(root: HTMLElement) {
  type Run = {
    node: Text | HTMLElement;
    start: number;
    end: number;
    group: number;
  };
  const runs: Run[] = [];
  let text = "",
    group = 0;
  function visit(node: Node) {
    let value: string;
    if (node instanceof Text) {
      // Markdown inserts formatting newlines between block elements. They are
      // absent from the PDF paragraph and must not move UTF-16 positions.
      if (
        node.data.trim() === "" &&
        node.parentElement?.matches(
          "ul,ol,table,thead,tbody,tr,.message-markdown,blockquote",
        )
      )
        return;
      value = node.data;
    } else if (node instanceof HTMLElement && node.hasAttribute("data-tex")) {
      const delimiter = node.classList.contains("display") ? "$$" : "$";
      value = delimiter + node.dataset.tex + delimiter;
    } else {
      if (
        node instanceof Element &&
        node.matches(
          'button,.code-toolbar,[role="status"],[aria-hidden="true"],.katex,.katex-mathml,.block-actions',
        )
      ) {
        group++;
        return;
      }
      const count = runs.length;
      node.childNodes.forEach(visit);
      // Fenced code acquires a final synthetic newline, even before highlighting.
      if (
        node instanceof HTMLElement &&
        node.matches("pre > code") &&
        runs.length > count &&
        text.endsWith("\n")
      ) {
        const last = runs.at(-1)!;
        text = text.slice(0, -1);
        if (--last.end === last.start) runs.pop();
      }
      return;
    }
    if (!value) return;
    const start = text.length;
    text += value;
    runs.push({
      node: node as Text | HTMLElement,
      start,
      end: text.length,
      group,
    });
  }
  visit(root);
  const split = (i: number) =>
    i > 0 &&
    i < text.length &&
    /[\udc00-\udfff]/.test(text[i]) &&
    /[\ud800-\udbff]/.test(text[i - 1]);
  function project(range: Range) {
    if (range.collapsed) return;
    let start: number | undefined,
      end = 0;
    for (const run of runs) {
      const { node } = run;
      if (!range.intersectsNode(node)) continue;
      const a =
        node instanceof Text && node === range.startContainer
          ? run.start + range.startOffset
          : run.start;
      const b =
        node instanceof Text && node === range.endContainer
          ? Math.min(run.end, run.start + range.endOffset)
          : run.end;
      if (a >= b) continue;
      start ??= a;
      end = b;
    }
    if (start === undefined) return;
    if (split(start)) start--;
    if (split(end)) end++;
    const raw = text.slice(start, end),
      quote = raw.trim();
    if (!quote) return;
    start += raw.length - raw.trimStart().length;
    return { start, end: start + quote.length, quote };
  }
  function restore(start: number, end: number): Range[] {
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end > text.length ||
      start >= end ||
      split(start) ||
      split(end)
    )
      return [];
    const ranges: Range[] = [];
    let previous = -1;
    for (const run of runs) {
      if (run.end <= start) continue;
      if (run.start >= end) break;
      const { node } = run;
      if (!(node instanceof Text) && (start > run.start || end < run.end))
        return [];
      if (previous !== run.group) {
        const range = document.createRange();
        if (node instanceof Text)
          range.setStart(node, Math.max(0, start - run.start));
        else range.setStartBefore(node);
        ranges.push(range);
        previous = run.group;
      }
      const range = ranges.at(-1)!;
      if (node instanceof Text)
        range.setEnd(node, Math.min(run.end, end) - run.start);
      else range.setEndAfter(node);
    }
    return ranges;
  }
  return { text, project, restore };
}
