import { usePaperColumns } from "./PaperColumns";

import type { TableColumn } from "./columns";

import {
  useLayoutEffect,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

import { savePaperPreferences } from "./actions";

import { defaultColumnWidths } from "./model";

import {
  dragHorizontally,
  fitColumnWidths,
  resizeBoundary,
  columnMinimums,
  resizeStep,
} from "./resize";

import type { RefObject } from "react";
import type { PaperLibraryPreferences } from "@neoread/core";
export function useColumnWidths({
  columnControls,
  listRef,
  loading,
  table,
  prefs,
  picking,
}: {
  columnControls: ReturnType<typeof usePaperColumns>;
  listRef: RefObject<HTMLDivElement | null>;
  loading: boolean;
  table: boolean;
  prefs: PaperLibraryPreferences;
  picking: boolean;
}) {
  // Widths follow the pointer locally and are saved once the drag ends.
  const [draftWidths, setDraftWidths] =
    useState<Partial<Record<TableColumn, number>>>();
  const [minimumWidths, setMinimumWidths] = useState<
    Partial<Record<TableColumn, number>>
  >({});
  const [tableSpace, setTableSpace] = useState(0);
  const visibleColumnKey = columnControls.visible.join(",");
  useLayoutEffect(() => {
    const root = listRef.current;
    if (loading || !table || !root) return;
    const measure = () => {
      const measured = columnMinimums(root);
      setMinimumWidths((previous) =>
        JSON.stringify(previous) === JSON.stringify(measured)
          ? previous
          : measured,
      );
      setTableSpace(root.clientWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    root
      .querySelectorAll(".paper-column-heading")
      .forEach((heading) => observer.observe(heading));
    return () => observer.disconnect();
  }, [loading, table, visibleColumnKey]);
  const savedWidths: Partial<Record<TableColumn, number>> = {
    ...defaultColumnWidths,
    ...prefs.columnWidths,
    ...draftWidths,
  };
  for (const column of columnControls.visible) {
    const width = savedWidths[column];
    if (width !== undefined)
      savedWidths[column] = Math.max(width, minimumWidths[column] ?? 0);
  }
  // The table never exceeds the pane: adding columns or a narrower window
  // squeezes saved widths instead of scrolling horizontally. The trailing
  // menu column and the batch checkbox column are 32px each.
  const columnWidths = fitColumnWidths(
    savedWidths,
    columnControls.visible,
    tableSpace - 32 - (picking ? 32 : 0),
    minimumWidths,
  );
  // Columns squeezed by fitting are saved at their displayed width alongside a
  // resize, so releasing the drag does not refit the columns that just moved.
  const fittedWidths = Object.fromEntries(
    columnControls.visible
      .filter((c) => columnWidths[c] !== savedWidths[c])
      .map((c) => [c, columnWidths[c]]),
  );
  // Once the title has an explicit width, spare space belongs to a blank
  // column so resizing any boundary (including the last) stays under the pointer.
  const fillTableSpace =
    columnWidths.title !== undefined ||
    !columnControls.visible.includes("title");
  const saveColumnWidths = (next: Partial<Record<TableColumn, number>>) =>
    void savePaperPreferences((p) => ({
      ...p,
      columnWidths: { ...p.columnWidths, ...next },
    }));
  const headerWidths = (cell: Element) =>
    Object.fromEntries(
      Array.from(
        cell.closest("tr")?.querySelectorAll<HTMLElement>("th[data-column]") ??
          [],
      ).map((th) => [th.dataset.column, th.getBoundingClientRect().width]),
    );
  const spareTableWidth = (cell: Element) =>
    cell
      .closest("tr")
      ?.querySelector<HTMLElement>('th[aria-hidden="true"]')
      ?.getBoundingClientRect().width ?? 0;
  const resizeColumn = (
    e: ReactPointerEvent<HTMLElement>,
    left: TableColumn[],
    right: TableColumn[],
  ) => {
    const minimums = columnMinimums(e.currentTarget.closest("tr")!);
    let current = headerWidths(e.currentTarget);
    let spareWidth = spareTableWidth(e.currentTarget);
    let previous = 0;
    let changedWidths: Partial<Record<TableColumn, number>> = {};
    dragHorizontally(
      e,
      (dx) => {
        // Reverse from the current layout instead of replaying the drag from
        // pointerdown, so columns already pushed aside do not snap back.
        const position = Math.round(dx);
        const result = resizeBoundary(
          current,
          left,
          right,
          position - previous,
          minimums,
          spareWidth,
        );
        previous = position;
        spareWidth = result.spareWidth;
        current = { ...current, ...result.widths };
        changedWidths = { ...changedWidths, ...result.widths };
        setDraftWidths({ ...fittedWidths, ...changedWidths });
      },
      () => {
        if (Object.keys(changedWidths).length)
          saveColumnWidths({ ...fittedWidths, ...changedWidths });
        setDraftWidths(undefined);
      },
    );
  };
  const nudgeColumn = (
    e: ReactKeyboardEvent<HTMLElement>,
    left: TableColumn[],
    right: TableColumn[],
  ) => {
    const dx = { ArrowLeft: -resizeStep, ArrowRight: resizeStep }[e.key];
    if (!dx) return;
    e.preventDefault();
    const current = headerWidths(e.currentTarget);
    saveColumnWidths({
      ...fittedWidths,
      ...resizeBoundary(
        current,
        left,
        right,
        dx,
        columnMinimums(e.currentTarget.closest("tr")!),
        spareTableWidth(e.currentTarget),
      ).widths,
    });
  };
  return { columnWidths, fillTableSpace, nudgeColumn, resizeColumn };
}
