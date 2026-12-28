// @vitest-environment jsdom
import { expect, it } from "vitest";
import { NoteWindow, visibleIn } from "./note-anchors";

const pane = (rect: DOMRect) => {
  const element = document.createElement("div");
  element.getBoundingClientRect = () => rect;
  return element;
};

it("only refreshes pinned notes at a visibility boundary in the scrolled pane", () => {
  const visible = new NoteWindow();
  const host = pane(new DOMRect(0, 20, 400, 600));
  host.scrollTop = 100;
  visibleIn(host, new DOMRect(40, 1225, 4, 4), visible);
  visibleIn(host, new DOMRect(40, -577, 4, 4), visible);
  host.scrollTop = 104;
  expect(visible.crossed(host)).toBe(false);
  host.scrollTop = 106;
  expect(visible.crossed(host)).toBe(true);
  expect(visible.crossed(document.body)).toBeFalsy();
});
it("keeps a horizontally scrolled-aside end but not one in a collapsed pane", () => {
  const end = new DOMRect(900, 100, 9, 9);
  // Text scrolled past the pane's right edge still shows its card.
  expect(visibleIn(pane(new DOMRect(0, 0, 400, 600)), end)).toBe(end);
  // The PDF page behind reflowed text is kept mounted at 0 px wide.
  expect(visibleIn(pane(new DOMRect(0, 0, 0, 600)), end)).toBeUndefined();
});
