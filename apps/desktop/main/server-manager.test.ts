import { expect, it, vi } from "vitest";
import { readyOrigin } from "./server-manager";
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
