// Keep this transient state off DOM attributes and React. Browser scrollend
// may fire between consecutive programmatic follows, even in one gesture.
const lastScroll = new WeakMap<Element, number>();
export function isReaderScrolling(pane: Element) {
  return performance.now() - (lastScroll.get(pane) ?? -Infinity) < 90;
}
export function recordScroll(pane: Element) {
  const started = !isReaderScrolling(pane);
  lastScroll.set(pane, performance.now());
  return started;
}
