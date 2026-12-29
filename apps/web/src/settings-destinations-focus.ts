import { useLayoutEffect, useRef } from "react";
import type { SettingsTarget } from "./settings-destinations";

/** Consume a target once, including panels mounted after a catalog or portal load. */
export function useSettingsAnchor(
  open: boolean,
  tab: string,
  target?: SettingsTarget,
) {
  const consumed = useRef<SettingsTarget | undefined>(undefined);
  const anchor = target?.anchor;
  useLayoutEffect(() => {
    if (!open || !anchor) {
      consumed.current = undefined;
      return;
    }
    if (consumed.current === target) return;
    if (tab !== target.tab) {
      // A manual tab change also cancels a pending delayed anchor.
      consumed.current = target;
      return;
    }
    let frame = 0;
    const observe = new MutationObserver(schedule);
    function schedule() {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const element = document.getElementById(anchor!);
        if (!element || element.closest("[hidden]")) return;
        observe.disconnect();
        consumed.current = target;
        element.tabIndex = -1;
        element.focus({ preventScroll: true });
        element.scrollIntoView({ block: "start" });
      });
    }
    observe.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["hidden"],
    });
    schedule();
    return () => {
      observe.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [open, tab, anchor, target]);
}
