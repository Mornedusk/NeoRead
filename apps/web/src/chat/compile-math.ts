import katex from "katex";
export type Expression = { value: string; display: boolean };
export function compileMath({ value, display }: Expression) {
  try {
    return katex.renderToString(value, {
      displayMode: display,
      throwOnError: true,
      trust: false,
      strict: "ignore",
      maxExpand: 100,
      maxSize: 20,
      output: "htmlAndMathml",
    });
  } catch {
    return null;
  }
}
