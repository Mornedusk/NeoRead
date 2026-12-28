// @vitest-environment jsdom
import { it, vi, expect } from "vitest";
import { requestMath } from "./math-cache";
it("prioritizes visible math, coalesces duplicates and drops unmounted work", async () => {
  const postMessage = vi.fn();
  let reply!: (data: string) => void;
  vi.stubGlobal(
    "Worker",
    class {
      postMessage = postMessage;
      onmessage!: (e: { data: string }) => void;
      constructor() {
        reply = (data) => this.onmessage({ data });
      }
    },
  );
  try {
    const node = document.createElement("span"),
      offscreen = document.createElement("span");
    offscreen.dataset.overscan = "";
    const notify = vi.fn(),
      expression = { value: "R^n", display: false };
    const cancel = requestMath(
      { ...expression, value: "old" },
      offscreen,
      notify,
    );
    requestMath(expression, node, notify);
    requestMath(expression, node, (html) => notify(html));
    await Promise.resolve();
    expect(postMessage).toHaveBeenCalledWith(expression);
    cancel?.();
    reply("<span>rendered</span>");
    await Promise.resolve();
    requestMath(expression, node, notify);
    expect(notify).toHaveBeenCalledTimes(3);
    expect(postMessage).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});
