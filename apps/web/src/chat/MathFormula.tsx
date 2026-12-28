import { useEffect, useRef, useState, type ReactNode } from "react";
import { cachedMath, mathKey, requestMath } from "./math-cache";
import type { Expression } from "./compile-math";
import "katex/dist/katex.min.css";
if (typeof document !== "undefined" && document.fonts?.load) {
  for (const face of ["KaTeX_Main", "KaTeX_Math"])
    void document.fonts.load("16px " + face).catch(() => {});
}
export default function MathFormula({
  value,
  display,
  fallback,
  pending,
}: Expression & { fallback?: ReactNode; pending?: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  const key = mathKey({ value, display });
  const [result, setResult] = useState<{ key: string; html: string | null }>();
  const html = result?.key === key ? result.html : cachedMath(key);
  useEffect(() => {
    if (!ref.current) return;
    return requestMath({ value, display }, ref.current, (html) =>
      setResult({ key, html }),
    );
  }, [value, display, key]);
  const props = {
    className: display ? "markdown-math display" : "markdown-math",
    "data-tex": value,
  };
  if (html === null)
    return (
      <span {...props}>
        {fallback ?? <span aria-label="公式无法显示">�</span>}
      </span>
    );
  if (html === undefined)
    return (
      <span
        {...props}
        ref={ref}
        aria-busy="true"
        style={pending == null ? { color: "transparent" } : undefined}
      >
        {pending ?? "\ufffc"}
      </span>
    );
  return (
    <span {...props} ref={ref} dangerouslySetInnerHTML={{ __html: html }} />
  );
}
