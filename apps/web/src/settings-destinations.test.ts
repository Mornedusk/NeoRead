import { expect, it, vi } from "vitest";
import {
  searchSettingsDestinations,
  settingsDestinations,
  settingsTabLabels,
} from "./settings-destinations";

const ids = (query: string) =>
  searchSettingsDestinations(query).map((destination) => destination.id);

it("finds a block by its name and by an English term only settings use", () => {
  expect(ids("快捷键")).toEqual(["settings-shortcuts"]);
  expect(ids("诊断")).toContain("settings-logs");
  expect(ids("easyscholar")).toEqual(["settings-journal-rank"]);
  expect(ids("agent")[0]).toBe("settings-agent-connection");
});

it("ranks blocks of a named tab after blocks that match the words", () => {
  const [first] = ids("阅读");
  expect(first).toBe("settings-document-context");
  expect(ids("阅读")).not.toContain("settings-agent-connection");
});

it("ignores blank queries and unknown words", () => {
  expect(searchSettingsDestinations("  ")).toEqual([]);
  expect(searchSettingsDestinations("量子隧穿")).toEqual([]);
});

it("gives every destination a unique element id", () => {
  const unique = new Set(settingsDestinations.map((it) => it.id));
  expect(unique.size).toBe(settingsDestinations.length);
});

it("labels every tab", () => {
  for (const destination of settingsDestinations) {
    expect(settingsTabLabels[destination.tab]).toBeTruthy();
  }
});

it("lists only settings backed by usable desktop APIs", () => {
  expect(ids("proxy")).toEqual([]);
  expect(ids("文献库位置")).toEqual([]);
  expect(ids("命令行工具")).toEqual([]);
  try {
    const desktop = {
      proxySettings: vi.fn(),
      saveProxySettings: vi.fn(),
      checkProxy: vi.fn(),
      libraryLocation: vi.fn(),
      moveLibrary: vi.fn(),
      commandLine: vi.fn(),
      setCommandLine: vi.fn(),
    };
    vi.stubGlobal("window", { neoreadDesktop: desktop });
    expect(ids("proxy")).toEqual(["settings-proxy"]);
    expect(ids("文献库位置")).toEqual(["settings-library-location"]);
    expect(ids("命令行工具")).toEqual(["settings-command-line"]);
  } finally {
    vi.unstubAllGlobals();
  }
});
