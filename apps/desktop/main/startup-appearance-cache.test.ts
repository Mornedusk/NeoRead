import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openStartupCache } from "./startup-appearance-cache";

it("persists the last chosen appearance and falls back safely for missing/corrupt cache", async () => {
  const directory = await mkdtemp(join(tmpdir(), "neoread-startup-theme-"));
  try {
    expect(openStartupCache(directory).appearance).toBe("system");
    const cache = openStartupCache(directory);
    const placement = {
      bounds: { x: 42, y: 30, width: 1200, height: 800 },
      maximized: true,
    };
    await Promise.all([
      cache.savePlacement(placement),
      cache.saveAppearance("dark"),
      cache.saveAppearance("light"),
    ]);
    expect(openStartupCache(directory).appearance).toBe("light");
    expect(
      JSON.parse(
        await readFile(join(directory, "startup-appearance.json"), "utf8"),
      ),
    ).toEqual({ appearance: "light", placement });
    expect(openStartupCache(directory).placement).toEqual(placement);
    await writeFile(
      join(directory, "startup-appearance.json"),
      JSON.stringify({
        appearance: "dark",
        placement: {
          ...placement,
          bounds: { ...placement.bounds, webPreferences: { sandbox: false } },
        },
      }),
    );
    expect(openStartupCache(directory).placement).toEqual(placement);
    await writeFile(join(directory, "startup-appearance.json"), "broken");
    expect(openStartupCache(directory).appearance).toBe("system");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
