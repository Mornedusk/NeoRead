// @vitest-environment jsdom
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { fadeStartup, waitForPaint } from "./startup-exit";

beforeEach(() => {
  vi.stubGlobal("performance", { getEntriesByName: () => [{}] });
});
afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete (document as { hidden?: boolean }).hidden;
});

it.each([true, false])(
  "waits through a frame after React commits (already mounted: %s)",
  async (mounted) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) =>
      frames.push(frame),
    );
    const app = document.createElement("main");
    document.body.append(app);
    if (mounted) app.dataset.startupReady = "true";
    const done = vi.fn();
    const pending = waitForPaint(true).then(done);
    if (!mounted) {
      expect(frames).toHaveLength(0);
      app.dataset.startupReady = "true";
    }
    await vi.advanceTimersByTimeAsync(0);
    frames.shift()!(0);
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    frames.shift()!(16);
    await pending;
    expect(done).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("fails a missing application instead of revealing an empty page", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const rejected = expect(waitForPaint(true)).rejects.toThrow("did not mount");
  await vi.runAllTimersAsync();
  await rejected;
});

function surface(reduced = false, hidden = false) {
  const media = Object.assign(new EventTarget(), { matches: reduced });
  vi.stubGlobal("matchMedia", () => media);
  Object.defineProperty(document, "hidden", {
    configurable: true,
    value: hidden,
  });
  const element = document.createElement("div");
  element.className = "surface";
  element.innerHTML = '<div class="bead"></div>';
  document.body.append(element);
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  const gate = { promise, resolve };
  const finish = vi.fn(() => gate.resolve());
  const animate = vi.fn(() => ({ finish, finished: gate.promise }));
  Object.assign(element, { animate });
  return { element, media, animate, finish, gate };
}

it("fades the live surface without copying or stopping the progress indicator", async () => {
  const { element, animate, gate } = surface();
  const bead = element.firstElementChild;
  const done = vi.fn();
  const exit = fadeStartup().then(done);
  expect(animate).toHaveBeenCalledWith(
    [{ opacity: 1 }, { opacity: 0 }],
    expect.objectContaining({ fill: "forwards" }),
  );
  expect(element.firstElementChild).toBe(bead);
  expect(done).not.toHaveBeenCalled();
  gate.resolve();
  await exit;
  expect(done).toHaveBeenCalledOnce();
});

it.each([
  [true, false],
  [false, true],
])("skips exit for reduced motion or hidden pages", async (reduced, hidden) => {
  const { animate } = surface(reduced, hidden);
  await fadeStartup();
  expect(animate).not.toHaveBeenCalled();
});

it.each(["change", "visibilitychange"])(
  "releases the fade and detaches listeners on %s",
  async (event) => {
    const { media, finish } = surface();
    const target = event === "change" ? media : document;
    const exit = fadeStartup();
    target.dispatchEvent(new Event(event));
    await exit;
    target.dispatchEvent(new Event(event));
    expect(finish).toHaveBeenCalledOnce();
  },
);
it("waits for a buffered contentful paint even after HTML finished loading", async () => {
  vi.stubGlobal("performance", { getEntriesByName: () => [] });
  let report!: (list: {
    getEntriesByName: (name: string) => unknown[];
  }) => void;
  const disconnect = vi.fn();
  vi.stubGlobal(
    "PerformanceObserver",
    class {
      constructor(callback: typeof report) {
        report = callback;
      }
      observe = vi.fn();
      disconnect = disconnect;
    },
  );
  const done = vi.fn();
  const gate = waitForPaint(false).then(done);
  report({ getEntriesByName: () => [] });
  await Promise.resolve();
  expect(done).not.toHaveBeenCalled();
  report({
    getEntriesByName: (name) => (name === "first-contentful-paint" ? [{}] : []),
  });
  await gate;
  expect(disconnect).toHaveBeenCalledOnce();
});
