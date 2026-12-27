import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type StartupAppearance = "system" | "light" | "sepia" | "dark";
const valid = (value: unknown): value is StartupAppearance =>
  value === "system" ||
  value === "light" ||
  value === "sepia" ||
  value === "dark";
const filename = "startup-appearance.json";

export interface Placement {
  bounds: Electron.Rectangle;
  maximized: boolean;
}
interface StartupState {
  appearance: StartupAppearance;
  placement?: Placement;
}

function parsePlacement(value: unknown): Placement | undefined {
  const placement = value as Partial<Placement> | null;
  if (!placement?.bounds || typeof placement.maximized !== "boolean") return;
  const { x, y, width, height } = placement.bounds;
  if (
    ![x, y, width, height].every(
      (n) => Number.isInteger(n) && Math.abs(n) <= 100000,
    ) ||
    width <= 0 ||
    height <= 0
  )
    return;
  // Never spread untrusted cache keys into BrowserWindow options.
  return { bounds: { x, y, width, height }, maximized: placement.maximized };
}

/** A single bounded read before first paint. Reader settings remain authoritative. */
function readState(directory: string): StartupState {
  const fallback: StartupState = { appearance: "system" };
  let fd: number | undefined;
  try {
    fd = openSync(join(directory, filename), "r");
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 256) return fallback;
    const value = JSON.parse(readFileSync(fd, "utf8"));
    return {
      appearance: valid(value?.appearance) ? value.appearance : "system",
      placement: parsePlacement(value?.placement),
    };
  } catch {
    return fallback;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function openStartupCache(directory: string) {
  let state = readState(directory);
  let pending = Promise.resolve();
  const target = join(directory, filename);
  const temporary = target + ".tmp";
  function save(next: StartupState) {
    const snapshot = JSON.stringify(next);
    if (snapshot === JSON.stringify(state)) return pending;
    state = next;
    pending = pending
      .catch(() => {})
      .then(async () => {
        await mkdir(directory, { recursive: true });
        await writeFile(temporary, snapshot, { mode: 0o600 });
        await rename(temporary, target);
      });
    return pending;
  }
  return {
    get appearance() {
      return state.appearance;
    },
    get placement() {
      return state.placement;
    },
    saveAppearance(appearance: unknown) {
      return save({
        ...state,
        appearance: valid(appearance) ? appearance : "system",
      });
    },
    savePlacement(placement: Placement) {
      return save({ ...state, placement });
    },
  };
}
