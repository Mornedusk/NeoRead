import { expect, it, vi } from "vitest";
import {
  normalizeSettingsTarget,
  type SettingsTab,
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

it("finds the engine sections in panel order and keeps translation in reading", () => {
  expect(ids("本地引擎")).toEqual([
    "settings-engine-hardware",
    "settings-local-models",
    "settings-layout",
  ]);
  for (const query of [
    "显卡",
    "本地引擎 显卡",
    "NEOREAD_PADDLE_VL_SLOTS",
    "GPU",
    "硬件 加速",
    "engine VRAM",
  ])
    expect(ids(query)).toEqual(["settings-engine-hardware"]);
  for (const query of [
    "本地引擎 下载源",
    "PaddleOCR",
    "PP-DocLayoutV4",
    "Hugging Face",
    "GGUF",
    "公式识别",
  ])
    expect(ids(query)).toEqual(["settings-local-models"]);
  for (const query of ["图片识别", "小图识别灵敏度", "figure panel"])
    expect(ids(query)).toEqual(["settings-layout"]);
  for (const query of ["正文翻译并发", "公式 原图", "同时翻译段数"])
    expect(ids(query)).toEqual(["settings-formula"]);
  expect(ids("concurrency")).toEqual([
    "settings-engine-hardware",
    "settings-formula",
  ]);
  expect(ids("e").length).toBe(8);
});

it("normalizes legacy anchors without redirecting generic reading links or observing unsupported targets", () => {
  for (const anchor of ["settings-local-models", "settings-layout"])
    expect(normalizeSettingsTarget({ tab: "reading", anchor })).toEqual({
      tab: "engine",
      anchor,
    });
  expect(normalizeSettingsTarget({ tab: "reading" })).toEqual({
    tab: "reading",
  });
  expect(
    normalizeSettingsTarget({ tab: "reading", anchor: "unknown" }),
  ).toEqual({ tab: "reading" });
  expect(
    normalizeSettingsTarget({ tab: "diagnostics", anchor: "settings-proxy" }),
  ).toEqual({ tab: "diagnostics" });
  expect(
    normalizeSettingsTarget({ tab: "engine", anchor: "settings-formula" }),
  ).toEqual({ tab: "reading", anchor: "settings-formula" });
  expect(normalizeSettingsTarget({ tab: "invalid" as SettingsTab })).toEqual({
    tab: "agent",
  });
});
