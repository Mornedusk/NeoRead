import { NavigationTree } from "../NavigationTree";

import { SearchResultText } from "../SearchResultText";

import { ListTree, Search } from "lucide-react";

import {
  locationLabel,
  type Document as ReaderDocument,
  type PDFBlock,
} from "@neoread/core";
import { Button } from "@neoread/ui/components/button";

import {
  Tabs,
  TabsList,
  TabsTrigger,
  TabsContent,
} from "@neoread/ui/components/tabs";
import { ScrollArea } from "@neoread/ui/components/scroll-area";

import { SearchInput } from "../SearchInput";

import type { useReaderPanels } from "./useReaderPanels";
import type { useReaderNavigation } from "./useReaderNavigation";
import type { useAnnotationState } from "./useAnnotationState";
import type { useReaderSearch } from "./useReaderSearch";
export function ReaderSidebar({
  readerPanels,
  readerNavigation,
  annotationState,
  readerSearch,
  doc,
  blocks,
  active,
}: {
  readerPanels: ReturnType<typeof useReaderPanels>;
  readerNavigation: ReturnType<typeof useReaderNavigation>;
  annotationState: ReturnType<typeof useAnnotationState>;
  readerSearch: ReturnType<typeof useReaderSearch>;
  doc: ReaderDocument;
  blocks: PDFBlock[];
  active: boolean;
}) {
  const { left, leftTab, setLeftTab } = readerPanels;
  const { toc, location, move } = readerNavigation;
  const { annotations, deleting, removeAnnotation } = annotationState;
  const {
    searching,
    search,
    searchInput,
    query,
    updateSearchQuery,
    results,
    openSearchResult,
    searchedQuery,
  } = readerSearch;
  return (
    <>
      {" "}
      <aside className="neoread-sidebar" data-open={left} inert={!left}>
        <Tabs
          value={leftTab}
          onValueChange={(value) => setLeftTab(String(value))}
          className="h-full gap-0"
        >
          <TabsList className="panel-tabs">
            <TabsTrigger value="toc">
              <ListTree className="size-3.5" />
              目录
            </TabsTrigger>
            <TabsTrigger value="search">
              <Search className="size-3.5" />
              搜索
            </TabsTrigger>
          </TabsList>
          <TabsContent value="toc" className="min-h-0 flex-1">
            <NavigationTree
              key={doc.id}
              documentId={doc.id}
              outline={toc}
              blocks={blocks}
              annotations={annotations}
              deleting={deleting}
              onDeleteBookmark={removeAnnotation}
              location={location}
              go={move}
              visible={active && left && leftTab === "toc"}
            />
          </TabsContent>
          <TabsContent
            value="search"
            className="sidebar-search-panel relative flex min-h-0 flex-1 flex-col gap-3 p-3"
          >
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!searching) void search();
              }}
              className="shrink-0"
            >
              <SearchInput
                icon
                aria-label="搜索文档"
                ref={searchInput}
                placeholder="搜索文档内容"
                value={query}
                onChange={(e) => updateSearchQuery(e.target.value)}
                onClear={() => updateSearchQuery("")}
              />
            </form>
            <ScrollArea className="min-h-0 flex-1">
              <div className="sidebar-search-results pb-12">
                {results.map((result) => (
                  <Button
                    key={result.id}
                    variant="ghost"
                    className="search-result"
                    onClick={() => openSearchResult(result)}
                  >
                    <small>
                      {locationLabel(result.location)}
                      {result.side === "translation"
                        ? " · 译文"
                        : result.side === "source"
                          ? " · 原文"
                          : ""}
                    </small>
                    <span>
                      <SearchResultText
                        text={result.excerpt}
                        query={searchedQuery}
                      />
                    </span>
                  </Button>
                ))}
              </div>
            </ScrollArea>
            <p
              role="status"
              className="pointer-events-none absolute bottom-3 left-1/2 z-10 -translate-x-1/2 rounded-full border border-border bg-popover px-3 py-1 text-xs whitespace-nowrap text-muted-foreground shadow-sm"
            >
              {searching ? "正在搜索…" : `${results.length} 个结果`}
            </p>
          </TabsContent>
        </Tabs>
      </aside>
    </>
  );
}
