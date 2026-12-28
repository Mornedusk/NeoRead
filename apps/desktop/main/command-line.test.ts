import { describe, expect, it } from "vitest";
import {
  commandLineStatus,
  pathWith,
  pathWithout,
  setCommandLine,
  windowsEnvironment,
} from "./command-line";
describe("Windows user PATH", () => {
  const bin = "C:\\Users\\a\\AppData\\Local\\Programs\\NeoRead\\resources\\bin";
  it("adds the directory once and keeps other entries verbatim", () => {
    const raw = "%USERPROFILE%\\.local\\bin;C:\\Tools;";
    const added = pathWith(raw, bin);
    expect(added).toBe(`%USERPROFILE%\\.local\\bin;C:\\Tools;${bin}`);
    expect(pathWith(added, bin.toUpperCase() + "\\")).toBe(added);
    expect(pathWith("", bin)).toBe(bin);
  });
  it("never lets an inherited variable turn a read into a write", () => {
    const env = {
      PATH: "C:\\Windows",
      NEOREAD_PATH_WRITE: "1",
      neoread_path_value: "",
      SystemRoot: "C:\\Windows",
    };
    expect(windowsEnvironment(env)).toEqual({
      PATH: "C:\\Windows",
      SystemRoot: "C:\\Windows",
    });
    expect(windowsEnvironment(env, "C:\\bin")).toEqual({
      PATH: "C:\\Windows",
      SystemRoot: "C:\\Windows",
      NEOREAD_PATH_VALUE: "C:\\bin",
    });
  });
  it("removes every spelling of the directory", () => {
    expect(pathWithout(`C:\\Tools;"${bin}";${bin}\\;D:\\x`, bin)).toBe(
      "C:\\Tools;D:\\x",
    );
  });
});

describe("development builds", () => {
  it("do not install the worktree binary", async () => {
    const host = {
      packaged: false,
      binary: "/repo/apps/desktop/bin/neoread",
      env: {},
    };
    expect(await commandLineStatus(host)).toEqual({
      supported: false,
      installed: false,
      location: host.binary,
    });
    await expect(setCommandLine(host, true)).rejects.toThrow("开发版");
  });
});

it.each(["linux", "darwin"] as const)(
  "disables PATH installation on %s",
  async (platform) => {
    const host = {
      platform,
      packaged: true,
      binary: "/opt/bin/neoread",
      env: {},
    };
    expect(await commandLineStatus(host)).toEqual({
      supported: false,
      installed: false,
      location: host.binary,
    });
    await expect(setCommandLine(host, true)).rejects.toThrow("不支持");
  },
);
