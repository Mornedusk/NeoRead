export type Appearance = "light" | "sepia" | "dark" | "system";
/** Last user-chosen reading layout, shared by PDF documents. */
export interface ReaderLayout {
  /** Expanded sidebar widths as percentages of the full reading workspace. */
  navigationWidth: number;
  assistantWidth: number;
  navigationOpen: boolean;
  assistantOpen: boolean;
  /** Source width in parallel mode, independent of its left/right position. */
  sourceWidth: number;
  swapped: boolean;
  /** Parallel mode stacks source and translation top and bottom. */
  stacked: boolean;
}
interface SessionSettings {
  /** Ordered open documents and the selected document; null selects the library. */
  readingSession?: { documentIds: string[]; activeId: string | null };
  /** App-controlled motion preference; independent of the operating system. */
  reducedMotion?: boolean;
  readerLayout?: Partial<ReaderLayout>;
  /** Opt in to copying text selections and selected annotations. */
  autoCopySelection?: boolean;
  /** Remembered library navigation sidebar width, in CSS pixels. */
  librarySidebarWidth?: number;
}
interface TranslationSettings {
  /** The language the reader reads natively: matching documents skip translation. */
  primaryLanguage?: "zh" | "en";
  autoTranslatePDF?: boolean;
  /** 0 means manual only; otherwise auto translate papers up to this many pages. */
  autoTranslateMaxPages?: number;
  /** Minimum layout score for figure panels, 0.2–0.5; lower finds more subfigures. */
  figurePanelConfidence?: number;
  /** Concurrent text translation batches, 1–5. */
  textTranslationConcurrency?: number;
  /** Translated text size in rem; smaller than the source by default. */
  translationFontSize?: number;
  /** "sans-serif", "serif" or an installed font family name. */
  translationFontFamily?: string;
  linkTranslationAnnotations?: boolean;
  /** Translation panes show formula images instead of their conversion. */
  formulaOriginal?: boolean;
  /** Translation panes show table images instead of their conversion; on unless false. */
  tableOriginal?: boolean;
  translationFontWeight?: "normal" | "bold";
}
interface AssistantSettings {
  /** Estimated total document-agent context; output and history reserve is included. */
  documentContextTokens?: number;
  /** AI conversation text scale; 1 keeps the existing size. */
  assistantFontScale?: number;
  /** AI conversation font: "sans-serif" keeps the interface font. */
  assistantFontFamily?: string;
  assistantFontWeight?: "normal" | "bold";
}
interface AnnotationSettings {
  /** The highlight palette, in order; the defaults apply when unset. */
  highlightColors?: HighlightColor[];
  /**
   * Show note cards without hovering: pinned to the original PDF page, and at
   * a default place in reflowed and translated text.
   */
  alwaysShowAnnotationCards?: boolean;
  /** Annotation note card opacity, 0.2–1. */
  annotationCardOpacity?: number;
  /**
   * Per annotation, in card units (CSS px at 100% PDF zoom): the card's
   * top-left from the end of its annotation on the PDF page, and an optional
   * resized box shared by every view. Reflowed text stores no position.
   */
  annotationCardLayouts?: Record<
    string,
    { x?: number; y?: number; w?: number; h?: number }
  >;
  /** The text selection toolbar opens on right click instead of on selecting. */
  selectionToolbarOnContextMenu?: boolean;
}
export interface ReaderTheme
  extends
    SessionSettings,
    TranslationSettings,
    AssistantSettings,
    AnnotationSettings {
  /** How figures and embedded images are displayed when a PDF uses dark mode. */
  pdfDarkImageMode?: "preserve" | "invert" | "adaptive";
  /** Contrast used for PDF text and paper while the dark reading appearance is active. */
  pdfDarkContrast?: "high" | "soft";
  appearance?: Appearance;
  /** Following the system: the palette used while the system is light. */
  systemLightMode?: "light" | "sepia";
  /** Following the system: graphite ("soft") or pure black ("high") PDFs while dark. */
  systemDarkContrast?: "high" | "soft";
  /** Custom #rrggbb accents, keyed by the resolved appearance. */
  brandColors?: Partial<Record<"light" | "sepia" | "dark" | "black", string>>;
  mode: "light" | "sepia" | "dark";
  fontSize: number;
  /** "sans-serif", "serif" or an installed font family name. */
  fontFamily: string;
  /** Reflowable source text weight. */
  fontWeight?: "normal" | "bold";
  lineHeight: number;
  /** Rendered text inset in px from each side of its reading pane. */
  readingMargin: number;
  scroll: boolean;
  zoom: number | "width";
  /** Explicit zoom preferences for individual PDFs; global zoom is the fallback. */
  documentZooms?: Record<string, number | "width">;
  /** Last reading mode for each PDF, restored when reopened. */
  documentReadingModes?: Record<
    string,
    "source" | "parallel" | "reflow" | "translation"
  >;
  /** The active reading mode uses a reflowed text column. */
  textReflow?: boolean;
  /** Show only reflowed source text in PDF original mode. */
  sourceReflow?: boolean;
  /** Clicking a paragraph centers and outlines it, with or without reflow. */
  blockFocus?: boolean;
}
export function validBrandColor(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length === 7 &&
    /^#[0-9a-f]{6}$/i.test(value)
  );
}

/** Keep only the four bounded color values when forwarding settings to another process. */
export function safeBrandColors(value: unknown): ReaderTheme["brandColors"] {
  if (!value || typeof value !== "object") return undefined;
  const colors: NonNullable<ReaderTheme["brandColors"]> = {};
  for (const mode of ["light", "sepia", "dark", "black"] as const) {
    const color = (value as Record<string, unknown>)[mode];
    if (validBrandColor(color)) colors[mode] = color;
  }
  return Object.keys(colors).length ? colors : undefined;
}

export interface HighlightColor {
  /** #rrggbb */
  value: string;
  label: string;
}
export const defaultTheme: ReaderTheme = {
  reducedMotion: false,
  autoCopySelection: false,
  autoTranslatePDF: true,
  pdfDarkImageMode: "adaptive",
  pdfDarkContrast: "soft",
  documentContextTokens: 0,
  appearance: "system",
  mode: "light",
  fontSize: 1.15,
  fontFamily: "serif",
  fontWeight: "normal",
  lineHeight: 1.8,
  readingMargin: 32,
  scroll: false,
  zoom: "width",
  translationFontSize: 1,
  assistantFontScale: 1,
  assistantFontFamily: "sans-serif",
  assistantFontWeight: "normal",
  translationFontFamily: "serif",
  translationFontWeight: "bold",
  linkTranslationAnnotations: true,
  textReflow: false,
  sourceReflow: false,
  formulaOriginal: false,
  tableOriginal: true,
  blockFocus: true,
  alwaysShowAnnotationCards: true,
  annotationCardOpacity: 0.8,
  selectionToolbarOnContextMenu: false,
};
