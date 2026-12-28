import { createContext, useContext, useMemo, type ReactNode } from "react";
import type {
  Document,
  PaperLibraryPreferences,
  Processing,
} from "@neoread/core";
import { useReaderStore } from "../store";
import {
  categoryParent,
  categoryTree,
  duplicateGroups,
  flattenCategories,
  inSmartCategory,
  managedViews,
  matchesView,
  paperCategories,
  paperTags,
  recentPapers,
  type CategoryNode,
  type PaperView,
} from "./model";

export function categoryIndex(documents: Document[], saved?: string[]) {
  const categories = paperCategories({ categories: saved }, documents);
  const tree = categoryTree(categories);
  const positions = new Map<string, { index: number; count: number }>();
  function visit(nodes: CategoryNode[]) {
    nodes.forEach((node, index) => {
      positions.set(node.name, { index, count: nodes.length });
      visit(node.children);
    });
  }
  visit(tree);
  const direct = new Map<string, Document[]>(),
    nested = new Map<string, Document[]>();
  function add(map: Map<string, Document[]>, name: string, doc: Document) {
    const list = map.get(name);
    if (!list) map.set(name, [doc]);
    else if (list.at(-1) !== doc) list.push(doc);
  }
  for (const doc of documents)
    for (const folder of doc.folders) {
      const name = folder.toLowerCase();
      add(direct, name, doc);
      for (let path = name; path; path = categoryParent(path))
        add(nested, path, doc);
    }
  return {
    categories,
    tree,
    nodes: flattenCategories(tree),
    positions: positions as ReadonlyMap<
      string,
      { index: number; count: number }
    >,
    members: (name: string, subcategories: boolean) =>
      (subcategories ? nested : direct).get(name.toLowerCase()) ?? [],
  };
}
function useIndex(documents: Document[], prefs: PaperLibraryPreferences) {
  const folders = useMemo(
    () => categoryIndex(documents, prefs.categories),
    [documents, prefs.categories],
  );
  const groups = useMemo(
    () => duplicateGroups(documents, prefs.notDuplicates),
    [documents, prefs.notDuplicates],
  );
  const smart = useMemo(
    () =>
      new Map(
        prefs.smartCategories?.map((item) => [
          item.id,
          documents.filter((doc) => inSmartCategory(doc, item)),
        ]),
      ),
    [documents, prefs.smartCategories],
  );
  const recent = useMemo(
    () => recentPapers(documents, prefs.pinned ?? []),
    [documents, prefs.pinned],
  );
  const base = useMemo(() => {
    const counts = new Map<PaperView, number>();
    const jobs = new Map<string, Processing>();
    for (const view of [...managedViews, "questions", "unfiled"] as const)
      counts.set(
        view,
        documents.filter((doc) => matchesView(doc, view, jobs)).length,
      );
    counts.set("all", documents.length);
    return {
      counts,
      byId: new Map(documents.map((doc) => [doc.id, doc])) as ReadonlyMap<
        string,
        Document
      >,
      tags: paperTags(documents),
    };
  }, [documents]);
  return useMemo(() => {
    const duplicates = groups.reduce((n, group) => n + group.length, 0);
    function members(
      view: PaperView,
      subcategories = prefs.subcategoryItems !== false,
    ) {
      if (view.startsWith("folder:"))
        return folders.members(view.slice(7), subcategories);
      if (view.startsWith("smart:")) return smart.get(view.slice(6)) ?? [];
    }
    return {
      folders,
      groups,
      duplicates,
      byId: base.byId,
      tags: base.tags,
      recent,
      members,
      count: (view: PaperView, subcategories?: boolean) =>
        view === "duplicates"
          ? duplicates
          : (base.counts.get(view) ??
            members(view, subcategories)?.length ??
            0),
    } as const;
  }, [folders, groups, smart, recent, base, prefs.subcategoryItems]);
}
const Index = createContext<ReturnType<typeof useIndex> | null>(null);
export function LibraryIndex({
  documents,
  children,
}: {
  documents: Document[];
  children: ReactNode;
}) {
  const prefs = useReaderStore((state) => state.libraryPreferences.papers);
  const index = useIndex(documents, prefs ?? {});
  return <Index.Provider value={index}>{children}</Index.Provider>;
}
export function useLibraryIndex() {
  const index = useContext(Index);
  if (!index) throw new Error("Missing library index");
  return index;
}
