import { expect, expectTypeOf, it, vi } from "vitest";
import { diagnosticRoute } from "@neoread/core/diagnostics";
import { api, type EnginePreference, type EngineStatus } from "./index";

it("uses the engine contract for snapshots, complete preferences and bodyless reprobes", async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({ probe: "timeout" }),
  );
  vi.stubGlobal("fetch", fetch);
  try {
    const { signal } = new AbortController();
    const pref: EnginePreference = { device: "cpu", slots: 12 };
    const requests = [
      api.localEngine(signal),
      api.configureLocalEngine(pref, signal),
      api.reprobeLocalEngine(signal),
    ];
    expectTypeOf(requests).toEqualTypeOf<Promise<EngineStatus>[]>();
    for (const request of requests) {
      expect((await request).probe).toBe("timeout");
    }
    expect(
      fetch.mock.calls.map(([path, init]) => {
        expect(init.signal).toBe(signal);
        expect(diagnosticRoute(path)).toBe(path);
        return [path, init.method, init.body];
      }),
    ).toEqual([
      ["/api/local-engine", "GET", undefined],
      ["/api/local-engine", "PUT", JSON.stringify(pref)],
      ["/api/local-engine/reprobe", "POST", undefined],
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});
