import { useBindings, useShortcut } from "../shortcuts/shortcuts";

import {
  readerLayout,
  sidebarLayout,
  updateReaderLayout,
} from "../neoread-layout";

import { useLayoutEffect, useRef, useState } from "react";

import { type ReaderAdapter, type ReaderTheme } from "@neoread/core";

import { usePanelRef } from "@neoread/ui/components/resizable";

import { documentTabsShown, useReaderStore } from "../store";

export function useReaderPanels({
  theme,
  adapter,
  active,
}: {
  theme: ReaderTheme;
  adapter: ReaderAdapter | undefined;
  active: boolean;
}) {
  const layout = readerLayout(theme.readerLayout);
  // Immersion is transient per open reader. Persisted widths and visibility
  // remain the source of truth when returning to normal reading.
  const [immersive, setImmersive] = useState(false);
  const left = !immersive && layout.navigationOpen;
  const right = !immersive && layout.assistantOpen;
  useShortcut(
    "immersive",
    () => {
      adapter?.cancelBlockFocus?.();
      setImmersive((value) => !value);
    },
    active,
  );
  const setLeft = (navigationOpen: boolean) => {
    adapter?.cancelBlockFocus?.();
    setImmersive(false);
    updateReaderLayout({ navigationOpen });
  };
  const setRight = (assistantOpen: boolean) => {
    adapter?.cancelBlockFocus?.();
    setImmersive(false);
    updateReaderLayout({ assistantOpen });
  };
  const initialLayout = useRef(sidebarLayout(layout));
  const leftPanel = usePanelRef();
  const rightPanel = usePanelRef();
  const panelGroup = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const group = panelGroup.current;
    const changes = [
      [leftPanel.current, left, layout.navigationWidth],
      [rightPanel.current, right, layout.assistantWidth],
    ] as const;
    if (
      !group ||
      !changes.some(([panel, open]) => panel && panel.isCollapsed() === open)
    )
      return;
    group.setAttribute("data-toggling", "");
    for (const [panel, open, width] of changes) {
      if (panel && panel.isCollapsed() === open) {
        if (open) panel.resize(`${width}%`);
        else panel.collapse();
      }
    }
    const timer = setTimeout(() => group.removeAttribute("data-toggling"), 240);
    return () => {
      clearTimeout(timer);
      group.removeAttribute("data-toggling");
    };
  }, [
    left,
    right,
    layout.navigationWidth,
    layout.assistantWidth,
    leftPanel,
    rightPanel,
  ]);
  const [rightTab, setRightTab] = useState("ai");
  const [leftTab, setLeftTab] = useState("toc");
  useShortcut("readerLeft", () => setLeft(!left), active);
  useShortcut("readerRight", () => setRight(!right), active);
  const bindings = useBindings();
  const tabsShown = useReaderStore(documentTabsShown);
  // With document tabs, the active reader's controls live in the tab bar.
  const [tabHosts, setTabHosts] = useState<{
    actions: HTMLElement;
    nav: HTMLElement;
  } | null>(null);
  useLayoutEffect(() => {
    const actions =
      active && tabsShown
        ? document.getElementById("document-tabbar-actions")
        : null;
    const nav = actions && document.getElementById("document-tabbar-nav");
    setTabHosts(actions && nav ? { actions, nav } : null);
  }, [active, tabsShown]);
  return {
    active,
    immersive,
    left,
    right,
    setLeft,
    setRight,
    initialLayout,
    leftPanel,
    rightPanel,
    panelGroup,
    rightTab,
    setRightTab,
    leftTab,
    setLeftTab,
    bindings,
    tabsShown,
    tabHosts,
  };
}
