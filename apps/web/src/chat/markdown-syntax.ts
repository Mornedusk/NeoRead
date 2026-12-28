import remarkCjkFriendly from "remark-cjk-friendly";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { visit } from "unist-util-visit";
import { remarkLatex } from "./remark-latex";

export const markdownSyntax = [
  remarkCjkFriendly,
  remarkGfm,
  remarkMath,
  remarkLatex,
];
const parser = unified().use(remarkParse).use(markdownSyntax);

// Intl.Segmenter can split at punctuation or line breaks inside math and
// fences. Use the renderer's grammar to identify indivisible source spans.
export function protectedSpans(text: string) {
  const spans: { start: number; end: number }[] = [];
  visit(
    parser.parse(text),
    ["math", "inlineMath", "code", "inlineCode", "link", "linkReference"],
    (node) => {
      const start = node.position?.start.offset,
        end = node.position?.end.offset;
      if (start !== undefined && end !== undefined) spans.push({ start, end });
    },
  );
  return spans;
}
