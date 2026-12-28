import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { nativeTarget } from "../apps/desktop/native-target.ts";
import { buildTarget } from "./build-target.mjs";
import { validateSource } from "./release-source.mjs";

// Run the same suite as CI when invoked directly with Node.
if (import.meta.main) {
  const { startVitest } = await import("vitest/node");
  const run = await startVitest("test", [fileURLToPath(import.meta.url)], {
    watch: false,
  });
  await run.close();
  process.exit(process.exitCode ?? 0);
}

describe("native targets", () => {
  it.each([
    ["win32", "x64", "windows", ".exe", true, true],
    ["linux", "x64", "linux", "", true, false],
    ["darwin", "arm64", "darwin", "", false, false],
    ["win32", "arm64", "windows", ".exe", false, false],
    ["linux", "arm64", "linux", "", false, false],
  ])(
    "%s-%s names and capabilities",
    (platform, arch, goos, suffix, processor, packaged) => {
      const host = { platform, arch, env: {} };
      expect(nativeTarget(platform, arch)).toMatchObject({
        server: "neoread-server" + suffix,
        cli: "neoread" + suffix,
        goos,
        processor,
        package: packaged,
        systemProxy: platform === "win32",
        pathInstaller: platform === "win32",
      });
      for (const [kind, enabled] of [
        ["processor", processor],
        ["package", packaged],
      ]) {
        if (enabled) expect(buildTarget(kind, host).goarch).toBe("amd64");
        else expect(() => buildTarget(kind, host)).toThrow("Unsupported");
      }
    },
  );
  it.each([
    ["win32", "package", "GOOS", "linux"],
    ["win32", "processor", "GOARCH", "arm64"],
    ["linux", "processor", "GOOS", "windows"],
    ["linux", "processor", "GOARCH", "386"],
  ])("rejects %s %s conflicts in %s", (platform, kind, key, value) => {
    expect(() =>
      buildTarget(kind, { platform, arch: "x64", env: { [key]: value } }),
    ).toThrow(key);
  });
  it("accepts matching Go target overrides", () => {
    expect(
      buildTarget("package", {
        platform: "win32",
        arch: "x64",
        env: { GOOS: "windows", GOARCH: "amd64" },
      }).cli,
    ).toBe("neoread.exe");
  });
});
describe("source version and release notes", () => {
  const old = [{ title: "已有" }],
    current = [...old, { title: "新增", body: "说明" }];
  const notes = {
    "0.16.9": [{ title: "上一系列" }],
    "0.17.0": old,
    "0.17.1": current,
  };
  it("only inherits entries within the same series", () => {
    for (const v of ["0.17.0", "0.17.1"])
      expect(validateSource(v, v, notes, "v" + v)).toBe(v);
  });
  it.each([
    ["0.17.1", "0.17.2", notes, undefined, "match"],
    ["0.17.1", "0.17.1", notes, "v0.17.0", "tag"],
    ["v0.17.1", "v0.17.1", notes, undefined, "version"],
    ["0.17.2", "0.17.2", notes, undefined, "0.17.2"],
    [
      "0.17.1",
      "0.17.1",
      { ...notes, "0.17.1": [{ title: "new" }] },
      undefined,
      "retain",
    ],
  ])(
    "rejects invalid release %s / %s / %j / %s",
    (version, desktop, entries, tag, reason) => {
      expect(() => validateSource(version, desktop, entries, tag)).toThrow(
        reason,
      );
    },
  );
  it.each(
    [
      [],
      [{}],
      [{ title: " " }],
      [{ title: "变更", body: "" }],
      [{ title: "变更", topic: 3 }],
    ].map((items) => [items]),
  )("rejects empty or invalid entries %j", (items) => {
    expect(() =>
      validateSource("0.17.0", "0.17.0", { "0.17.0": items }),
    ).toThrow();
  });
});
