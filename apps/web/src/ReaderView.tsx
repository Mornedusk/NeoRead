import { useEffect, useRef, useState } from "react";
import type {
  Annotation,
  PDFBlock,
  Document,
  ReaderAdapter,
  ReaderEvents,
  ReaderTheme,
  TOCItem,
} from "@neoread/core";
import { Spinner } from "@neoread/ui/components/spinner";
import { toast } from "sonner";
import { diagnosticError } from "@neoread/core/diagnostics";
import { reportDiagnostic } from "./diagnostics";
export function ReaderView({
  document: doc,
  active = true,
  theme,
  annotations,
  blocks = [],
  onReady,
  onOutlineChange,
  events,
}: {
  document: Document;
  active?: boolean;
  theme: ReaderTheme;
  annotations: Annotation[];
  blocks?: PDFBlock[];
  onReady: (adapter: ReaderAdapter) => void;
  onOutlineChange: (items: TOCItem[]) => void;
  events: ReaderEvents;
}) {
  const host = useRef<HTMLDivElement>(null);
  const adapter = useRef<ReaderAdapter | null>(null);
  const latest = useRef({
    theme,
    annotations,
    blocks,
    events,
    onReady,
    onOutlineChange,
    documentId: doc.id,
    active,
  });
  latest.current = {
    theme,
    annotations,
    blocks,
    events,
    onReady,
    onOutlineChange,
    documentId: doc.id,
    active,
  };
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  useEffect(() => {
    let disposed = false;
    const current = () => !disposed && latest.current.documentId === doc.id;
    setLoading(true);
    setError("");
    const container = document.createElement("div");
    container.className = "neoread-engine";
    host.current!.append(container);
    let engine: ReaderAdapter | undefined;
    const setup = async () => {
      const { PDFReaderAdapter } = await import("./readers/pdf");
      if (!current()) return;
      engine = new PDFReaderAdapter(container, {
        readingAnchor: (anchor) => {
          if (current() && latest.current.active)
            latest.current.events.readingAnchor?.(anchor);
        },
        blockFocus: (block) => {
          if (current() && latest.current.active)
            latest.current.events.blockFocus?.(block);
        },
        annotationHover: (target) => {
          if (current() && latest.current.active)
            latest.current.events.annotationHover?.(target);
        },
        annotation: (target) => {
          if (current() && latest.current.active)
            latest.current.events.annotation?.(target);
        },
        zoom: (zoom, origin, widthRatio) => {
          if (current() && latest.current.active) {
            if (origin === "layout")
              latest.current.events.zoom?.(zoom, origin, widthRatio);
            else if (origin) latest.current.events.zoom?.(zoom, origin);
            else latest.current.events.zoom?.(zoom);
          }
        },
        blockHover: (block) => {
          if (current() && latest.current.active)
            latest.current.events.blockHover?.(block);
        },
        blockAction: (block, action) => {
          if (current() && latest.current.active)
            latest.current.events.blockAction?.(block, action);
        },
        location: (...args) => {
          if (current() && latest.current.active)
            latest.current.events.location(...args);
        },
        selection: (selection) => {
          if (current() && latest.current.active)
            latest.current.events.selection(selection);
        },
        linkPreview: (preview) => {
          if (current() && latest.current.active)
            latest.current.events.linkPreview?.(preview);
        },
        internalLink: (origin) => {
          if (current() && latest.current.active)
            latest.current.events.internalLink?.(origin);
        },
      });
      engine.preferTheme?.(latest.current.theme);
      await engine.open(doc);
      if (!current()) return;
      await engine.setTheme(latest.current.theme);
      if (!current()) return;
      await engine.highlight(latest.current.annotations).catch((e) => {
        if (current()) toast.error(e.message);
      });
      if (!current()) return;
      engine.setBlocks?.(latest.current.blocks);
      adapter.current = engine;
      latest.current.onReady(engine);
      setLoading(false);
      void engine
        .getTOC()
        .then((toc) => {
          if (current()) latest.current.onOutlineChange(toc);
        })
        .catch((e) => {
          if (!current()) return;
          reportDiagnostic({
            level: "warn",
            event: "pdf.outline.failed",
            ...diagnosticError(e),
          });
          toast.error(e.message);
        });
    };
    const pending = setup().catch((e) => {
      if (current()) {
        setError(e.message);
        setLoading(false);
      }
    });
    return () => {
      disposed = true;
      adapter.current = null;
      void pending
        .finally(async () => {
          await engine?.destroy();
          container.remove();
        })
        .catch(() => {});
    };
  }, [doc.id]);
  useEffect(() => {
    if (!active) return;
    void adapter.current?.setTheme(theme).catch((e) => toast.error(e.message));
  }, [theme, active]);
  useEffect(() => {
    void adapter.current
      ?.highlight(annotations)
      .catch((e) => toast.error(e.message));
  }, [annotations]);
  useEffect(() => {
    adapter.current?.setBlocks?.(blocks);
  }, [blocks]);
  return (
    <div
      className="neoread-stage"
      data-theme={theme.mode}
      data-dark-contrast={theme.pdfDarkContrast ?? "soft"}
    >
      <div className="neoread-host" ref={host} />
      {loading && (
        <div className="neoread-loading">
          <Spinner />
          <p>正在打开…</p>
        </div>
      )}
      {error && (
        <div className="neoread-loading">
          <h3>这份文档暂时无法打开</h3>
          <p className="max-w-md text-center text-sm text-muted-foreground">
            {error}
          </p>
        </div>
      )}
    </div>
  );
}
