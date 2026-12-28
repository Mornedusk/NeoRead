import remarkCjkFriendly from "remark-cjk-friendly";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { SKIP, visit } from "unist-util-visit";
import { remarkLatex } from "./remark-latex";

export const markdownSyntax = [
  remarkCjkFriendly,
  remarkGfm,
  remarkMath,
  remarkLatex,
];
const parser = unified().use(remarkParse).use(markdownSyntax);

export const markdownSource = /\$|\\[([]/;

// Keep sentence boundaries outside inline constructs and fenced blocks.
export function protectedSpans(text: string, mathOnly = false) {
  const spans: { start: number; end: number }[] = [];
  visit(
    parser.parse(text),
    mathOnly
      ? ["math", "inlineMath"]
      : ["math", "inlineMath", "code", "inlineCode", "link", "linkReference"],
    (node) => {
      const start = node.position?.start.offset,
        end = node.position?.end.offset;
      if (start !== undefined && end !== undefined) spans.push({ start, end });
      return SKIP;
    },
  );
  return spans;
}
