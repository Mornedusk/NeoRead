import { expect, it } from "vitest";
import { firstRowBelow, ReadingSync } from "./pdf-reading";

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
  sync.following("translation", 0);
  expect(sync.canFollow("translation", 100)).toBe(false);
  expect(sync.canFollow("translation", 1000)).toBe(false);
  sync.input("translation");
  expect(sync.canFollow("translation", 1001)).toBe(true);
  sync.following("source", 1001);
  expect(sync.canFollow("source", 1100)).toBe(false);
});
