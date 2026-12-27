import { expect, it } from "vitest";

import { availableReadingModes, clampReadingMode } from "./reading-mode";

it("offers every mode to a document in another language", () => {
  const all = ["source", "parallel", "reflow", "translation"];
  expect(availableReadingModes(false)).toEqual(all);
});

it("keeps the original and reflow for a first-language document", () => {
  expect(availableReadingModes(true)).toEqual(["source", "reflow"]);
});

it("returns a stale stored mode to the original", () => {
  expect(clampReadingMode("translation", true)).toBe("source");
  expect(clampReadingMode("parallel", true)).toBe("source");
  expect(clampReadingMode("reflow", true)).toBe("reflow");
  expect(clampReadingMode("translation", false)).toBe("translation");
});
