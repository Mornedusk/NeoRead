import remarkCjkFriendly from "remark-cjk-friendly";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { remarkLatex } from "./remark-latex";

export const markdownSyntax = [
  remarkCjkFriendly,
  remarkGfm,
  remarkMath,
  remarkLatex,
];

export const markdownSource = /\$|\\[([]/;
