import type { ReaderAdapter } from "@neoread/core";

/** One explicit command can outlive both a page load and its scroll animation.
 * Either pane or the native viewer can revoke it, including between stages. */
export class NavigationToken {
  private readonly controller = new AbortController();

  get cancelled() {
    return this.controller.signal.aborted;
  }
  cancel() {
    this.controller.abort();
  }
  onCancel(stop: () => void) {
    this.controller.signal.addEventListener("abort", stop, { once: true });
  }
}

export type NavigationCommands = Pick<
  ReaderAdapter,
  | "goTo"
  | "jumpToAnnotation"
  | "focusBlock"
  | "focusSentences"
  | "focusPassages"
  | "next"
  | "previous"
>;

/** Internal capability. The workspace only sees the public ReaderAdapter. */
export interface NavigationEngine extends ReaderAdapter {
  beginNavigation?(token: NavigationToken): NavigationCommands;
}
