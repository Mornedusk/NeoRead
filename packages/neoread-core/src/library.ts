import type { DocumentLocation } from "./location";

export type DocumentCategory = "book" | "article" | "paper";
export type PaperItemType =
  | "journal"
  | "conference"
  | "preprint"
  | "thesis"
  | "book"
  | "chapter"
  | "report"
  | "other";
/** CSL-style name: given/family for split names, name for one literal name. */
export interface Creator {
  given?: string;
  family?: string;
  name?: string;
}
export type MetadataSource = "file" | "lookup" | "manual";
export interface PaperMetadata {
  itemType?: PaperItemType;
  suggestedTitle?: string;
  translatedTitle?: string;
  shortTitle?: string;
  creators?: Creator[];
  affiliation?: string;
  /** YYYY, YYYY-MM or YYYY-MM-DD. */
  date?: string;
  venue?: string;
  venueShort?: string;
  volume?: string;
  issue?: string;
  pages?: string;
  publisher?: string;
  doi?: string;
  arxiv?: string;
  isbn?: string;
  url?: string;
  abstract?: string;
  language?: string;
  /** The reader's own note on the item; never looked up. */
  remark?: string;
  /** The reader's own 1–5 star rating; absent or 0 when unrated. */
  rating?: number;
  /** Where each field came from; successful lookups can replace existing values. */
  sources?: Partial<Record<string, MetadataSource>>;
  /** Automatic lookup state for papers imported from files. */
  lookup?: "pending" | "done" | "notFound" | "failed";
  lookedUpAt?: string;
}
export type PaperMetadataField = Exclude<
  keyof PaperMetadata,
  "sources" | "lookup" | "lookedUpAt" | "suggestedTitle"
>;
export type ReadingStatus = "unread" | "reading" | "done";
export type PaperSort =
  | "opened"
  | "added"
  | "year"
  | "published"
  | "progress"
  | "size"
  | "title"
  | "author"
  | "venue"
  | "status"
  | "notes";
/** Metadata columns of the paper table. */
export type PaperColumn =
  | "authors"
  | "year"
  | "published"
  | "tags"
  | "progress"
  | "doi"
  | "arxiv"
  | "size"
  | "venue"
  | "added"
  | "opened"
  | "notes"
  | "status"
  | "remark";
export interface JournalRankBadge {
  key: string;
  name: string;
  value: string;
  subject?: string;
  year?: string;
}
export interface JournalRankResult {
  status: "found" | "notFound" | "notApplicable" | "noVenue" | "disabled";
  badges: JournalRankBadge[];
  checkedAt?: string;
}
export interface JournalRankConfig {
  enabled: boolean;
  hasKey: boolean;
  filterMode: "include" | "exclude";
  selected: string[];
  available: { key: string; name: string }[];
}
/** Sidebar organization kept separately by the book and paper libraries. */
export interface LibrarySidebarPreferences {
  /** Category (folder) order, including categories without documents. */
  categories?: string[];
  /** Pinned sidebar entries: "view:<id>", "folder:<path>", "smart:<id>" or "doc:<id>". */
  pinned?: string[];
  /** Hidden built-in views ("view:<id>") and categories ("folder:<path>", "smart:<id>"). */
  hidden?: string[];
  /** Categories whose subcategories are folded in the sidebar. */
  collapsed?: string[];
  /** Folded sidebar sections, by heading ("置顶", "阅读", "分类", "最近阅读"). */
  collapsedSections?: string[];
  /** A category also lists documents filed in its subcategories (default on). */
  subcategoryItems?: boolean;
  /** Colored categories; the n-th one is toggled with the number key n. */
  colorCategories?: { name: string; color: string }[];
}
export interface PaperLibraryPreferences extends LibrarySidebarPreferences {
  /** Categories that collect every paper carrying all of their tags. */
  smartCategories?: SmartCategory[];
  /** Paper pairs ("<id>:<id>", ids sorted) marked as not duplicates. */
  notDuplicates?: string[];
  sort?: PaperSort;
  /** Reverse the natural order of `sort`. */
  sortReverse?: boolean;
  /** Paper display; table by default, and a legacy "list" also shows as cards. */
  layout?: "card" | "table" | "graph";
  /** Show author names under paper titles (default on). */
  showAuthors?: boolean;
  /** Size of paper cards relative to the default. */
  cardScale?: number;
  /** Visible table columns in order. */
  columns?: PaperColumn[];
  /** Whether the title column is shown (default on). */
  showTitle?: boolean;
  /** Order of all table columns, including hidden ones. */
  columnOrder?: ("title" | PaperColumn)[];
  /** Widths of resized table columns in CSS pixels. */
  columnWidths?: Partial<Record<"title" | PaperColumn, number>>;
  /** Width of the paper detail panel in CSS pixels. */
  detailWidth?: number;
  /** Look up metadata from the DOI or arXiv ID printed in imported PDFs. */
  autoLookup?: boolean;
  citationStyle?: "gb7714" | "apa" | "bibtex" | "ris" | "csl-json";
  citationOrder?: "author" | "year" | "custom";
}
export interface SmartCategory {
  id: string;
  name: string;
  /** A paper belongs when it has every one of these tags. */
  tags: string[];
}
export interface LibraryPreferences {
  /** Optional contact email sent only to Crossref for its polite pool. */
  crossrefEmail?: string;
  showBilingualTitles?: boolean;
  papers?: PaperLibraryPreferences;
}
export interface TagFilter {
  tags: string[];
  match: "all" | "any";
}
export interface Document {
  category: DocumentCategory;
  categorySource: "default" | "ai" | "manual";
  classificationStatus: "idle" | "pending" | "running" | "failed" | "done";
  classificationError: string;
  tags: string[];
  /** Paper-library categories; "a/b" is nested in "a". */
  folders: string[];
  /** Large documents are parsed and translated by chapter. */
  byChapter?: boolean;
  /** Set while the document is in the trash. */
  deletedAt?: string;
  metadata: PaperMetadata;
  readingStatus: ReadingStatus;
  noteCount: number;
  /** Additional files and links, excluding the primary PDF. */
  attachmentCount?: number;
  /** Highlights and underlines. */
  highlightCount: number;
  /** Questions without an answer that are not resolved. */
  openQuestionCount: number;
  /** Documents linked as related, in both directions; may include trashed ones. */
  related: string[];
  id: string;
  type: "pdf";
  title: string;
  author: string;
  size: number;
  createdAt: string;
  lastOpenedAt: string;
  favorite: boolean;
  progress?: DocumentLocation;
  percentage: number;
}
export type NavigationKind = "heading" | "bookmark";
export interface NavigationEdit {
  label?: string;
  kind?: NavigationKind;
  /** Missing means automatic placement; null explicitly moves to the root. */
  parentId?: string | null;
  collapsed?: boolean;
  deleted?: boolean;
}
export interface DocumentNavigation {
  revision: number;
  entries: Record<string, NavigationEdit>;
}
export interface TOCItem {
  kind?: NavigationKind;
  originalLabel?: string;
  /** Canonical source reading order, independent of the edited hierarchy. */
  order?: number[];

  id: string;
  label: string;
  location: DocumentLocation;
  children: TOCItem[];
}
export interface SearchResult {
  id: string;
  excerpt: string;
  location: DocumentLocation;
  blockId?: string;
  side?: "source" | "translation";
}
