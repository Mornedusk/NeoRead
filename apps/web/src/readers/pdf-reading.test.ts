import { expect, it, vi } from "vitest";
import { firstRowBelow, ReadingSync, ScrollGeometry } from "./pdf-reading";

it("locates a row in logarithmic reads, without keeping stale heights across frames", () => {
  const rows = Array.from({ length: 4096 }, (_, i) => i);
  let height = 10,
    reads = 0;
  const element = (i: number) => {
    reads++;
    return {
      top: i * height,
      bottom: (i + 1) * height,
      left: 0,
      width: 1,
      height,
    };
  };
  expect(firstRowBelow(rows, 30720, element)?.index).toBe(3072);
  expect(reads).toBeLessThanOrEqual(13);
  height *= 2;
  expect(firstRowBelow(rows, 30720, element)?.index).toBe(1536);
  expect(firstRowBelow(rows, 100000, element)).toBeUndefined();
});

it("never feeds programmatic scrolling back and transfers control on user input", () => {
  const sync = new ReadingSync();
  sync.input("source");
  sync.following("translation");
  expect(sync.canFollow("translation")).toBe(false);
  expect(sync.canFollow("translation")).toBe(false);
  sync.input("translation");
  expect(sync.canFollow("translation")).toBe(true);
  sync.following("source");
  expect(sync.canFollow("source")).toBe(false);
});

it("invalidates a thousand PDF pages without measuring them on divider resize", () => {
  let resize!: () => void;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(cb: () => void) {
        resize = cb;
      }
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("cancelAnimationFrame", () => {});
  try {
    const rect = vi.fn(() => ({
      top: 0,
      left: 0,
      bottom: 100,
      height: 100,
      width: 100,
    }));
    const pages = Array.from(
      { length: 1000 },
      () => ({ getBoundingClientRect: rect }) as unknown as HTMLElement,
    );
    const host = {
      scrollTop: 0,
      scrollLeft: 0,
      clientHeight: 100,
      getBoundingClientRect: () => ({
        left: 0,
        top: 0,
        width: 100,
        height: 100,
      }),
    } as HTMLElement;
    const geometry = new ScrollGeometry();
    geometry.observe(host, pages);
    for (let i = 0; i < 100; i++) resize();
    expect(rect).not.toHaveBeenCalled();
    geometry.read(host).rect(pages[499]);
    geometry.read(host).rect(pages[499]);
    expect(rect).toHaveBeenCalledOnce();
    geometry.disconnect();
  } finally {
    vi.unstubAllGlobals();
  }
});
