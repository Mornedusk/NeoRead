import { expect, it, vi } from "vitest";
import { readyOrigin, startupWatchdog } from "./server-manager";
vi.mock("electron", () => ({ app: {} }));
const url = "http://127.0.0.1:1234";
const token = "session";
it("accepts a matching local startup handshake", () => {
  expect(readyOrigin(JSON.stringify({ url, token }), token)).toBe(url);
});
it.each([
  { url, token: "other" },
  { url },
  { url: "http://example.org:1234", token },
  { url: url + "/api", token },
  { url: "http://127.0.0.1:0", token },
])("rejects an invalid startup handshake %#", (ready) => {
  expect(() => readyOrigin(JSON.stringify(ready), token)).toThrow();
});
it("renews startup only for increasing migration work and stops after ready", () => {
  vi.useFakeTimers();
  try {
    const timeout = vi.fn(),
      w = startupWatchdog(timeout);
    vi.advanceTimersByTime(19000);
    expect(w.advance("NEOREAD_BLOCK_MIGRATION 12")).toBe(true);
    vi.advanceTimersByTime(19000);
    expect(timeout).not.toHaveBeenCalled();
    for (const line of [
      "NEOREAD_BLOCK_MIGRATION 12",
      "NEOREAD_BLOCK_MIGRATION 9",
      "NEOREAD_BLOCK_MIGRATION 14 extra",
      "unrelated",
    ])
      w.advance(line);
    vi.advanceTimersByTime(1000);
    expect(timeout).toHaveBeenCalledTimes(1);
    const ready = startupWatchdog(timeout);
    ready.stop();
    ready.advance("NEOREAD_BLOCK_MIGRATION 2");
    vi.advanceTimersByTime(30000);
    expect(timeout).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
it("bounds total startup despite continued progress", () => {
  vi.useFakeTimers();
  try {
    const timeout = vi.fn(),
      w = startupWatchdog(timeout);
    for (let i = 1; i <= 91; i++) {
      vi.advanceTimersByTime(10000);
      w.advance("NEOREAD_BLOCK_MIGRATION " + i);
    }
    expect(timeout).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
