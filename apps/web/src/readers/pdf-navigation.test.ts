// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import type { PDFViewer } from "../pdfjs-viewer";
import { PDFReadingNavigation } from "./pdf-navigation";

it("cancels an in-flight page move on pointer input without reporting the destination as reached", async () => {
  const host = document.createElement("div"),
    node = document.createElement("div");
  host.getBoundingClientRect = () => new DOMRect(0, 0, 600, 600);
  node.getBoundingClientRect = () =>
    new DOMRect(0, 1200 - host.scrollTop, 800, 1000);
  const nav = new PDFReadingNavigation(
    host,
    { getPageView: () => ({ div: node }) } as unknown as PDFViewer,
    vi.fn(),
    () => [],
    { location: vi.fn(), selection: vi.fn() },
  );
  try {
    const pending = nav.goTo(2);
    await vi.waitFor(() => expect(host.scrollTop).toBeGreaterThan(0));
    expect(host.scrollTop).toBeLessThan(1176);
    host.dispatchEvent(new MouseEvent("pointerdown"));
    host.scrollTop = 42;
    expect(await pending).toBe(false);
    expect(host.scrollTop).toBe(42);
    expect(await nav.goTo(2)).toBe(true);
    expect(host.scrollTop).toBe(1176);
  } finally {
    nav.destroy();
  }
});

it("jumps to an annotation in one step, its top just above the view center", () => {
  const host = document.createElement("div"),
    node = document.createElement("div");
  Object.defineProperty(host, "clientHeight", { value: 600 });
  Object.defineProperty(host, "clientWidth", { value: 800 });
  host.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
  // Zoomed wider than the view, as in the screenshot report.
  node.getBoundingClientRect = () =>
    new DOMRect(-host.scrollLeft, 1200 - host.scrollTop, 1600, 1000);
  const nav = new PDFReadingNavigation(
    host,
    { getPageView: () => ({ div: node }) } as unknown as PDFViewer,
    vi.fn(),
    () => [],
    { location: vi.fn(), selection: vi.fn() },
  );
  try {
    const pending = nav.goTo(2);
    expect(nav.jumpTo(2, { x: 0.1, y: 0.5, right: 0.4 })).toBe(true);
    expect(host.scrollTop).toBe(1200 + 500 - 300 - 5);
    // Fully in view horizontally: the page does not shift sideways.
    expect(host.scrollLeft).toBe(0);
    nav.jumpTo(2, { x: 0.6, y: 0.5, right: 0.8 });
    expect(host.scrollLeft).toBe((960 + 1280) / 2 - 400);
    return pending.then((reached) => expect(reached).toBe(false));
  } finally {
    nav.destroy();
  }
});
