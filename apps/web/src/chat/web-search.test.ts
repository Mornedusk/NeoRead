import { it, expect } from "vitest";
import { webSearchEnabled } from "./web-search";
it("uses the opt-in independent of the harness", () => {
  expect(webSearchEnabled("new-cli", true)).toBe(true);
  expect(webSearchEnabled("new-cli")).toBe(false);
  expect(webSearchEnabled("", true)).toBe(false);
});
