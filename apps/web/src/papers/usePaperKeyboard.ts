import type { Document } from "@neoread/core";

import { toggleCategoryFor } from "./actions";

import { usePaperUI } from "./state";

import { useAttachments } from "./attachments";

import type { RefObject } from "react";
import type { PaperLibraryPreferences } from "@neoread/core";
export function usePaperKeyboard({
  listRef,
  graph,
  ui,
  visibleIds,
  picking,
  prefs,
  pickedDocs,
  selected,
  selectedId,
}: {
  listRef: RefObject<HTMLDivElement | null>;
  graph: boolean;
  ui: ReturnType<typeof usePaperUI.getState>;
  visibleIds: string[];
  picking: boolean;
  prefs: PaperLibraryPreferences;
  pickedDocs: Document[];
  selected: Document | undefined;
  selectedId: string | null;
}) {
  const focusRow = (id: string) =>
    requestAnimationFrame(() =>
      listRef.current
        ?.querySelector<HTMLElement>(`[data-paper-id="${id}"]`)
        ?.focus(),
    );
  const onListKey = (e: React.KeyboardEvent) => {
    // The graph owns its node navigation and viewport keyboard shortcuts.
    if (graph) return;
    if (
      (e.target as Element).closest(
        "input, textarea, [role=menu], [role=dialog]",
      )
    )
      return;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a") {
      e.preventDefault();
      ui.startPicking(visibleIds);
      return;
    }
    if (e.key === "Escape") {
      if (picking) ui.stopPicking();
      else ui.select(null);
      return;
    }
    // Number keys toggle the colored category in that position.
    const colored = prefs.colorCategories?.[Number(e.key) - 1];
    if (
      /^[1-9]$/.test(e.key) &&
      colored &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey
    ) {
      const targets = picking ? pickedDocs : selected ? [selected] : [];
      if (!targets.length) return;
      e.preventDefault();
      void toggleCategoryFor(targets, colored.name);
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!picking) {
        const rows = Array.from(
          listRef.current?.querySelectorAll<HTMLElement>(
            "[data-paper-id], [data-attachment-row]",
          ) || [],
        );
        const current = (
          document.activeElement as Element
        )?.closest<HTMLElement>("[data-paper-id], [data-attachment-row]");
        const index = current
          ? rows.indexOf(current)
          : rows.findIndex((row) => row.dataset.paperId === selectedId);
        const next =
          rows[
            Math.max(
              0,
              Math.min(
                rows.length - 1,
                index + (e.key === "ArrowDown" ? 1 : -1),
              ),
            )
          ];
        if (next) {
          next.focus();
          if (next.dataset.paperId) {
            useAttachments.setState({ selected: null });
            ui.select(next.dataset.paperId);
          } else next.click();
        }
        return;
      }
      const index = visibleIds.indexOf(
        (document.activeElement as HTMLElement)?.dataset.paperId ||
          selectedId ||
          "",
      );
      const next =
        visibleIds[
          Math.max(
            0,
            Math.min(
              visibleIds.length - 1,
              index + (e.key === "ArrowDown" ? 1 : -1),
            ),
          )
        ];
      if (next) {
        if (!picking) ui.select(next);
        focusRow(next);
      }
    }
  };
  return { onListKey, focusRow };
}
