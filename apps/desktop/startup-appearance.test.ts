import { expect, it } from "vitest";
import {
  startupAppearance,
  startupAppearanceFromHash,
} from "./startup-appearance";

it("passes only bounded appearance values through the initial fragment", () => {
  const theme = startupAppearance({
    appearance: "dark",
    pdfDarkContrast: "high",
    systemLightMode: "sepia",
    systemDarkContrast: "soft",
    mode: "dark",
    brandColors: { black: "#00Aa11", light: "#12", unknown: "#112233" },
    prompt: "private settings",
  });
  const fragment =
    "#" + new URLSearchParams({ appearance: JSON.stringify(theme) });
  expect(startupAppearanceFromHash(fragment)).toEqual({
    appearance: "dark",
    pdfDarkContrast: "high",
    systemLightMode: "sepia",
    systemDarkContrast: "soft",
    mode: "dark",
    brandColors: { black: "#00Aa11" },
  });
  expect(fragment).not.toContain("private");
  expect(startupAppearance({ appearance: "x".repeat(50000) })).toEqual({});
});

it("ignores missing or malformed fragments", () => {
  expect(startupAppearanceFromHash("")).toBeUndefined();
  expect(startupAppearanceFromHash("#appearance=%")).toBeUndefined();
});
