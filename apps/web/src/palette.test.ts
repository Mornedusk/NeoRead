// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { defaultTheme } from "@neoread/core";
import {
  applyDocumentTheme,
  defaultBrandColor,
  themeBrandColor,
} from "./appearance";
import type { Tone } from "./tone";
import { stages } from "./processing-telemetry";

const names = [
  "library",
  "reading",
  "discovery",
  "positive",
  "attention",
  "agent",
  "archive",
  "critical",
] as const satisfies readonly Tone[];
const sheet = document.createElement("style");
sheet.textContent = readFileSync("apps/web/src/styles/tokens.css", "utf8");
beforeEach(() => {
  document.head.append(sheet);
});
afterEach(() => {
  sheet.remove();
  applyDocumentTheme(defaultTheme);
});

// Tokens use sRGB hex and achromatic OKLCH. In the latter, linear RGB = L cubed.
function rgb(value: string) {
  const gray = /^oklch\(([\d.]+) 0 0\)$/.exec(value);
  if (gray) {
    const y = Number(gray[1]) ** 3;
    const c = y <= 0.0031308 ? y * 12.92 : 1.055 * y ** (1 / 2.4) - 0.055;
    return [c, c, c];
  }
  expect(value).toMatch(/^#[\da-f]{6}$/i);
  return [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16) / 255);
}
function mix(ink: number[], base: number[], amount: number) {
  return ink.map((c, i) => c * amount + base[i] * (1 - amount));
}
function luminance(rgb: number[]) {
  const [r, g, b] = rgb.map((c) =>
    c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function check(ink: number[], surface: number[], threshold = 4.5) {
  const a = luminance(ink),
    b = luminance(surface);
  expect(
    (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05),
  ).toBeGreaterThanOrEqual(threshold);
}

for (const [mode, pdfDarkContrast, brand] of [
  ["light", "soft", "#a04428"],
  ["sepia", "soft", "#8b391e"],
  ["dark", "soft", "#ffb195"],
  ["dark", "high", "#ffbc9d"],
] as const) {
  const theme = { mode, pdfDarkContrast };
  const { mode: key } = themeBrandColor(theme);
  it(
    key + " keeps icons, soft badges, text and focus visible across surfaces",
    () => {
      applyDocumentTheme(theme);
      const css = getComputedStyle(document.documentElement);
      const token = (name: string) => css.getPropertyValue("--" + name).trim();
      expect(defaultBrandColor()).toBe(brand);
      expect(token("brand")).toBe("var(--brand-default)");
      expect(token("ring")).toBe("var(--icon-discovery)");
      expect(token("tone-mix")).toBe(mode === "dark" ? "12%" : "8%");
      const surfaces = ["background", "popover", "muted", "accent"].map(
        (name) => rgb(token(name)),
      );
      if (mode === "dark") surfaces.push(rgb(token("tab-active")));
      surfaces.push(mix(rgb(brand), rgb(token("muted")), 0.1));
      for (const bg of surfaces) {
        check(rgb(token("foreground")), bg);
        check(rgb(token("muted-foreground")), bg);
        check(rgb(token("icon-discovery")), bg, 3);
      }
      // The chart and the translucent speed readout use the stage ink.
      for (const { tone } of Object.values(stages)) {
        const ink = rgb(token("icon-" + tone));
        check(ink, mix(ink, rgb(token("popover")), 0.03));
        check(ink, mix(ink, rgb(token("popover")), 0.06));
      }
      const badge = document.createElement("span");
      badge.className = "tone-soft";
      document.body.append(badge);
      for (const name of names) {
        badge.dataset.tone = name;
        const style = getComputedStyle(badge);
        expect(style.getPropertyValue("--tone")).toBe(
          "var(--icon-" + name + ")",
        );
        expect(style.color).toBe("var(--tone)");
        expect(
          style.backgroundColor
            .replace(/\s+/g, " ")
            .replace("( ", "(")
            .replace(" )", ")"),
        ).toBe(
          "color-mix(in srgb, var(--tone) var(--tone-mix), var(--surface))",
        );
        const ink = rgb(token("icon-" + name));
        for (const bg of surfaces) check(ink, bg);
        for (const bg of ["background", "popover"]) {
          check(
            ink,
            mix(ink, rgb(token(bg)), parseFloat(token("tone-mix")) / 100),
          );
        }
      }
      badge.remove();
    },
  );
  it(
    key +
      " preserves custom colors, resets to CSS and keeps primary buttons readable",
    () => {
      for (const custom of [
        "#000000",
        "#ffffff",
        "#757575",
        "#767676",
        "#ff00ff",
        undefined,
      ]) {
        applyDocumentTheme({
          ...theme,
          brandColors: custom ? { [key]: custom } : {},
        });
        const css = getComputedStyle(document.documentElement);
        expect(defaultBrandColor()).toBe(brand);
        expect(css.getPropertyValue("--brand")).toBe(
          custom ?? "var(--brand-default)",
        );
        expect(css.getPropertyValue("--ring")).toBe("var(--icon-discovery)");
        expect(css.getPropertyValue("--primary")).toBe(
          mode === "sepia"
            ? "color-mix(in srgb, var(--brand) 90%, var(--background))"
            : "var(--brand)",
        );
        const color = rgb(custom ?? brand);
        const primary =
          mode === "sepia"
            ? mix(color, rgb(css.getPropertyValue("--background")), 0.9)
            : color;
        check(rgb(css.getPropertyValue("--primary-foreground")), primary);
      }
    },
  );
}
