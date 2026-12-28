import { useLayoutEffect, useMemo, useState } from "react";
import { api } from "@neoread/api";
import type { DocumentNavigation, NavigationEdit } from "@neoread/core";
import { toast } from "sonner";
import { reportDiagnostic } from "./diagnostics";
import {
  editNavigation,
  emptyNavigation,
  flattenTOC,
  moveNavigation,
  type NavigationItem,
} from "./navigation-model";

type Project = (state: DocumentNavigation) => NavigationItem[];
type Field = keyof Omit<NavigationEdit, "deleted">;
interface Intent {
  ids: readonly string[];
  patch: NavigationEdit;
  before: Map<string, Pick<NavigationItem, Field>>;
  finish: (saved: boolean) => void;
}

// Only replay a command against the same targets. Changes to unrelated fields
// survive rebasing. Moving a subtree must still respect the new source order.
function conflict(tree: NavigationItem[], { ids, patch, before }: Intent) {
  const current = new Map(flattenTOC(tree).map((item) => [item.id, item]));
  for (const id of ids) {
    const item = current.get(id);
    if (!item) return { reason: "missing_item", message: "目录项已不存在" };
    if (patch.collapsed !== undefined && !item.children.length)
      return { reason: "missing_children", message: "该目录已没有子项" };
    const prior = before.get(id);
    if (!prior) continue; // Explicit retry after the target was restored.
    const fields = patch.deleted
      ? (["label", "parentId", "kind"] as const)
      : (Object.keys(patch) as Field[]);
    if (
      fields.some(
        (field) => item[field] !== prior[field] && item[field] !== patch[field],
      )
    )
      return { reason: "field_conflict", message: "目录项已被其他编辑修改" };
  }
  if (patch.parentId !== undefined) {
    const message = moveNavigation(tree, ids, patch.parentId);
    if (message) return { reason: "invalid_move", message };
  }
}

class NavigationController {
  private confirmed = emptyNavigation();
  private pending: Intent[] = [];
  private running = false;
  private reload = true;
  private error = "";
  private notify?: () => void;
  private projected = this.confirmed;
  constructor(
    private documentId: string,
    private project: Project,
  ) {}

  connect(notify: () => void) {
    this.notify = notify;
    void this.flush();
    return () => {
      this.notify = undefined;
    };
  }
  setProject(project: Project) {
    this.project = project;
  }
  snapshot() {
    return {
      state: this.projected,
      loaded: !this.reload,
      error: this.error,
      savePending: this.pending.length > 0,
      load: () => this.flush(),
      change: (ids: readonly string[], patch: NavigationEdit) =>
        this.enqueue(ids, patch),
    };
  }
  private enqueue(ids: readonly string[], patch: NavigationEdit) {
    const targets = new Set(ids);
    const before: Intent["before"] = new Map();
    for (const { id, label, parentId, collapsed, kind } of flattenTOC(
      this.project(this.projected),
    )) {
      if (targets.has(id)) before.set(id, { label, parentId, collapsed, kind });
    }
    return new Promise<boolean>((finish) => {
      this.pending.push({ ids, patch, before, finish });
      this.projected = editNavigation(this.projected, ids, patch);
      this.notify?.();
      void this.flush();
    });
  }
  private reject(intent: Intent, reason: string) {
    intent.finish(false);
    if (this.notify)
      toast.error(reason, {
        action: {
          label: "重试",
          onClick: () => {
            if (this.notify) void this.enqueue(intent.ids, intent.patch);
          },
        },
      });
  }
  // pending[0] owns the in-flight request. Never release a later edit's
  // completion callback or replace the confirmed revision on a failed PUT.
  private async flush() {
    if (this.running) return;
    this.running = true;
    this.error = "";
    try {
      while (this.reload || this.pending.length) {
        if (this.reload) {
          this.notify?.();
          try {
            this.confirmed = await api.navigation(this.documentId);
            this.reload = false;
          } catch (error) {
            this.error = (error as Error).message;
            return; // Retry GET with the queue intact.
          }
        }
        const head = this.pending[0];
        if (!head) break;
        const reason = conflict(this.project(this.confirmed), head);
        if (reason) {
          this.pending.shift();
          // GET/PUT are covered by diagnosticFetch. A local rejection sends no PUT.
          reportDiagnostic({
            level: "warn",
            event: "navigation.edit_rejected",
            detail: reason.reason,
          });
          this.reject(head, reason.message);
          continue;
        }
        this.projected = this.pending.reduce(
          (state, intent) => editNavigation(state, intent.ids, intent.patch),
          this.confirmed,
        );
        this.notify?.();
        try {
          this.confirmed = await api.saveNavigation(
            this.documentId,
            editNavigation(this.confirmed, head.ids, head.patch),
          );
          head.finish(true);
        } catch (error) {
          this.reload = true;
          this.reject(head, (error as Error).message);
        }
        this.pending.shift();
      }
      this.projected = this.confirmed;
    } finally {
      this.running = false;
      this.notify?.();
    }
  }
}

// ReaderSidebar keys the tree by document. A detached controller finishes its
// own writes but cannot publish into the next document.
export function useNavigationController(documentId: string, project: Project) {
  const controller = useMemo(
    () => new NavigationController(documentId, project),
    [documentId],
  );
  const [, refresh] = useState(0);
  useLayoutEffect(() => controller.setProject(project), [controller, project]);
  useLayoutEffect(
    () => controller.connect(() => refresh((n) => n + 1)),
    [controller],
  );
  return controller.snapshot();
}
