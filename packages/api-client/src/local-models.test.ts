import { afterEach, expect, it, vi } from "vitest";
import { api } from "./index";

afterEach(() => vi.unstubAllGlobals());

it("reads, updates, downloads and cancels local models", async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({}),
  );
  vi.stubGlobal("fetch", fetch);
  await api.localModels();
  await api.updateLocalModels({ source: "hf-mirror" });
  await api.downloadLocalModel("vision");
  await api.downloadLocalModel("vision", true);
  expect(fetch.mock.calls.map(([url, init]) => [url, init.method])).toEqual([
    ["/api/local-models", undefined],
    ["/api/local-models", "PUT"],
    ["/api/local-models/vision/download", "POST"],
    ["/api/local-models/vision/download", "DELETE"],
  ]);
  expect(fetch.mock.calls[1][1].body).toBe(
    JSON.stringify({ source: "hf-mirror" }),
  );
});
