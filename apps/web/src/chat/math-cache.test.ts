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

it("expires silent workers, rejects stale replies and continues after a bounded retry", async () => {
  vi.resetModules();
  vi.useFakeTimers();
  const workers: Stub[] = [];
  class Stub {
    onmessage!: (e: { data: string }) => void;
    terminate = vi.fn();
    postMessage = vi.fn();
    constructor() {
      workers.push(this);
    }
  }
  vi.stubGlobal("Worker", Stub);
  try {
    const { requestMath } = await import("./math-cache");
    const node = document.createElement("span"),
      first = vi.fn(),
      next = vi.fn();
    requestMath({ value: "hung", display: true }, node, first);
    requestMath({ value: "next", display: true }, node, next);
    await vi.advanceTimersByTimeAsync(4001);
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    workers[0].onmessage({ data: "stale" });
    expect(first).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4001);
    expect(first).toHaveBeenCalledWith(null);
    workers[2].onmessage({ data: "ok" });
    expect(next).toHaveBeenCalledWith("ok");
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
