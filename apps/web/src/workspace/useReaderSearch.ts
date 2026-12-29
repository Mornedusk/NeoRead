import { useShortcut } from "../shortcuts/shortcuts";

import { useEffect, useRef, useState } from "react";

import {
  type Document as ReaderDocument,
  type ReaderAdapter,
  type SearchResult,
} from "@neoread/core";

import { toast } from "sonner";

import type { useReaderPanels } from "./useReaderPanels";
export function useReaderSearch({
  readerPanels,
  doc,
  active,
  adapter,
}: {
  readerPanels: ReturnType<typeof useReaderPanels>;
  doc: ReaderDocument;
  active: boolean;
  adapter: ReaderAdapter | undefined;
}) {
  const { setLeft, setLeftTab } = readerPanels;
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchResult[]>([]);
  const [searchedQuery, setSearchedQuery] = useState("");
  const searchInput = useRef<HTMLInputElement>(null);
  const [searching, setSearching] = useState(false);
  const searchSerial = useRef(0);
  useEffect(() => {
    searchSerial.current++;
    setQuery("");
    setResults([]);
    setSearchedQuery("");
    setSearching(false);
  }, [doc.id]);
  useShortcut(
    "search",
    () => {
      setLeft(true);
      setLeftTab("search");
      requestAnimationFrame(() => searchInput.current?.focus());
    },
    active,
  );
  const updateSearchQuery = (value: string) => {
    searchSerial.current++;
    setQuery(value);
    setResults([]);
    setSearchedQuery("");
    setSearching(false);
  };
  const search = async () => {
    if (!adapter) return;
    const serial = ++searchSerial.current;
    setSearching(true);
    try {
      const found = await adapter.search(query.trim());
      if (serial === searchSerial.current) {
        setResults(found);
        setSearchedQuery(query.trim());
      }
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      if (serial === searchSerial.current) setSearching(false);
    }
  };
  const openSearchResult = (result: SearchResult) => {
    const go = adapter?.focusLocation
      ? adapter.focusLocation(result.location, result.side)
      : adapter?.goTo(result.location);
    void go?.catch((error) => toast.error(error.message));
  };
  return {
    query,
    results,
    searchedQuery,
    searchInput,
    searching,
    updateSearchQuery,
    search,
    openSearchResult,
  };
}
