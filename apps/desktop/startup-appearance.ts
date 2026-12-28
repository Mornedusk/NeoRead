import {
  safeBrandColors,
  type ReaderTheme,
} from "../../packages/neoread-core/src/index";

const choices = {
  appearance: ["system", "light", "sepia", "dark"],
  mode: ["light", "sepia", "dark"],
  pdfDarkContrast: ["high", "soft"],
  systemLightMode: ["light", "sepia"],
  systemDarkContrast: ["high", "soft"],
};

/** Only bounded appearance values enter the initial URL fragment. */
export function startupAppearance(settings: unknown): Partial<ReaderTheme> {
  if (!settings || typeof settings !== "object") return {};
  const values = settings as Record<string, unknown>;
  const appearance: Partial<ReaderTheme> = Object.fromEntries(
    Object.entries(choices).flatMap(([key, allowed]) => {
      const value = values[key];
      return typeof value === "string" && allowed.includes(value)
        ? [[key, value]]
        : [];
    }),
  );
  const brandColors = safeBrandColors(values.brandColors);
  if (brandColors) appearance.brandColors = brandColors;
  return appearance;
}

export function startupAppearanceFromHash(hash: string) {
  const value = new URLSearchParams(hash.slice(1)).get("appearance");
  if (!value) return;
  try {
    return startupAppearance(JSON.parse(value));
  } catch {
    return undefined;
  }
}
