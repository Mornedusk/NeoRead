import remarkCjkFriendly from "remark-cjk-friendly";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { SKIP, visit } from "unist-util-visit";
import { remarkLatex } from "./remark-latex";
import { remarkLayoutScripts } from "./remark-scripts";

export const markdownSyntax = [
  remarkCjkFriendly,
  remarkGfm,
  remarkMath,
  remarkLatex,
  remarkLayoutScripts,
];
const parser = unified().use(remarkParse).use(markdownSyntax);

// Route potential formulas and layout scripts to the shared Markdown parser.
export const markdownSource = /\$|\\[([]|[_^]\{/;

// Keep sentence boundaries outside inline constructs and fenced blocks.
export function protectedSpans(text: string) {
  const spans: { start: number; end: number }[] = [];
  visit(
    parser.parse(text),
    [
      "math",
      "inlineMath",
      "code",
      "inlineCode",
      "link",
      "linkReference",
      "layoutScript",
    ],
    (node) => {
      const start = node.position?.start.offset,
        end = node.position?.end.offset;
      if (start !== undefined && end !== undefined) spans.push({ start, end });
      return SKIP;
    },
  );
  return spans;
}

// Strip only the scripts the renderer actually typesets. Preserve source
// offsets for projecting the layout back onto extracted sentences.
export function layoutText(text: string) {
  const scripts: { start: number; end: number; body: string }[] = [];
  if (!text.includes("{")) return { plain: text, scripts };
  let plain = "",
    at = 0;
  visit(parser.parse(text), "layoutScript", (node) => {
    const start = node.position?.start.offset,
      end = node.position?.end.offset;
    const body = node.children[0];
    if (start === undefined || end === undefined || body.type !== "text")
      return;
    plain += text.slice(at, start) + body.value;
    scripts.push({ start, end, body: body.value });
    at = end;
  });
  return { plain: plain + text.slice(at), scripts };
}
