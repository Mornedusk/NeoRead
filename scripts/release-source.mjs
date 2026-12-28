import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

function readJSON(path) {
  return JSON.parse(
    readFileSync(new URL("../" + path, import.meta.url), "utf8"),
  );
}

export function validateSource(version, desktopVersion, notes, tag) {
  if (version !== desktopVersion)
    throw new Error("Root and desktop versions must match");
  if (
    typeof version !== "string" ||
    !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)
  )
    throw new Error("Invalid release version");
  if (tag && tag !== "v" + version)
    throw new Error("Release tag must match app version");
  const items = notes?.[version];
  if (!Array.isArray(items) || !items.length)
    throw new Error(`Missing docs/release-notes.json entries for ${version}`);
  const nonEmpty = (value) => typeof value === "string" && value.trim();
  for (const item of items) {
    if (
      !nonEmpty(item?.title) ||
      (item.body !== undefined && !nonEmpty(item.body)) ||
      (item.topic !== undefined && !nonEmpty(item.topic))
    )
      throw new Error(
        `Invalid release note for ${version}: expected title and optional non-empty body/topic`,
      );
  }
  // Patch releases in a 0.x series carry forward the previous published notes.
  const [major, minor, patch] = version.split(".");
  if (major === "0" && /^\d+$/.test(patch)) {
    const prior = Object.keys(notes)
      .filter(
        (key) =>
          key.startsWith("0." + minor + ".") &&
          /^0\.\d+\.\d+$/.test(key) &&
          Number(key.split(".")[2]) < Number(patch),
      )
      .sort((a, b) => Number(b.split(".")[2]) - Number(a.split(".")[2]))[0];
    if (
      prior &&
      !(
        items.length > notes[prior].length &&
        isDeepStrictEqual(items.slice(0, notes[prior].length), notes[prior])
      )
    )
      throw new Error(
        `Release notes for ${version} must retain ${prior} and append the new changes`,
      );
  }
  return version;
}

export function checkSource() {
  return validateSource(
    readJSON("package.json").version,
    readJSON("apps/desktop/package.json").version,
    readJSON("docs/release-notes.json"),
    process.env.RELEASE_TAG,
  );
}

if (import.meta.main)
  console.log(
    `Validated NeoRead ${checkSource()} source version and release notes`,
  );
