// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi, afterEach, beforeEach } from "vitest";
import { api } from "@neoread/api";
import type { JournalRankConfig } from "@neoread/core";
import {
  createJournalRankResource,
  journalRankResource,
  useJournalRank,
} from "./journal-rank";
import { JournalRankSettings } from "../JournalRankSettings";
import { JournalRankBadges } from "./JournalRankBadges";

vi.mock("@neoread/api", () => ({
  api: {
    journalRankConfig: vi.fn(),
    saveJournalRankConfig: vi.fn(),
    documentJournalRank: vi.fn(),
  },
}));
const config: JournalRankConfig = {
  enabled: true,
  hasKey: true,
  filterMode: "include",
  selected: ["sci"],
  available: [{ key: "sci", name: "SCI" }],
};
const payload = {
  enabled: true,
  filterMode: config.filterMode,
  selected: ["sci"],
};
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetAllMocks();
  journalRankResource.store.setState({ config: null, status: "idle" });
});
afterEach(() => vi.unstubAllGlobals());

it("ignores a pre-save read even if the old enabled snapshot arrives last", async () => {
  const resource = createJournalRankResource();
  let finish!: (c: JournalRankConfig) => void;
  vi.mocked(api.journalRankConfig).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const pending = resource.load();
  await resource.load();
  expect(api.journalRankConfig).toHaveBeenCalledOnce();
  const response = {
    ...config,
    enabled: false,
    key: "should never be retained",
  };
  vi.mocked(api.saveJournalRankConfig).mockResolvedValue(response);
  await resource.save({ ...payload, enabled: false, key: "replacement" });
  finish(config);
  await pending;
  expect(resource.store.getState().config).toEqual({
    ...config,
    enabled: false,
    resultRevision: 1,
  });
});
it("retries a failed read, shares it on remount, and retries badge lookup only on a key change", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  function Library() {
    const { config } = useJournalRank();
    return <JournalRankBadges config={config} id="a" venue="Nature" />;
  }
  vi.mocked(api.journalRankConfig)
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue(config);
  vi.mocked(api.documentJournalRank)
    .mockRejectedValueOnce(new Error("bad key"))
    .mockResolvedValue({
      status: "found",
      badges: [{ key: "sci", name: "SCI", value: "Q1" }],
    });
  try {
    await act(async () =>
      root.render(
        <>
          <Library />
          <JournalRankSettings />
        </>,
      ),
    );
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      "读取失败",
    );
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[role="alert"] button')!.click(),
    );
    expect(api.journalRankConfig).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain("bad key");
    vi.mocked(api.saveJournalRankConfig).mockResolvedValue({
      ...config,
      selected: [],
    });
    await act(async () =>
      journalRankResource.save({ ...payload, selected: [] }),
    );
    expect(api.documentJournalRank).toHaveBeenCalledOnce();
    vi.mocked(api.saveJournalRankConfig).mockResolvedValue(config);
    await act(async () =>
      journalRankResource.save({ ...payload, key: "replacement" }),
    );
    expect(api.documentJournalRank).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain("SCI Q1");
    await act(async () => root.render(null));
    await act(async () => root.render(<Library />));
    expect(api.journalRankConfig).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
  }
});

it("clears the key draft after save and on closing its form", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  vi.mocked(api.journalRankConfig).mockResolvedValue(config);
  vi.mocked(api.saveJournalRankConfig).mockResolvedValue(config);
  const field = () =>
    host.querySelector<HTMLInputElement>("input[type=password]")!;
  const enter = () =>
    act(async () => {
      const input = field();
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(input, "new-draft");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  try {
    await act(async () => root.render(<JournalRankSettings />));
    await enter();
    await act(async () =>
      host
        .querySelector<HTMLButtonElement>("input[type=password] + button")!
        .click(),
    );
    expect(api.saveJournalRankConfig).toHaveBeenCalledWith({
      ...payload,
      key: "new-draft",
    });
    expect(field().value).toBe("");
    await enter();
    expect(field().value).toBe("new-draft");
    expect(JSON.stringify(journalRankResource.store.getState())).not.toContain(
      "new-draft",
    );
    await act(async () => root.render(null));
    await act(async () => root.render(<JournalRankSettings />));
    expect(field().value).toBe("");
  } finally {
    await act(async () => root.unmount());
  }
});
