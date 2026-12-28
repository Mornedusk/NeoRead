import {
  useEffect,
  useLayoutEffect,
  useContext,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import type {
  Annotation,
  ReaderAnnotationTarget,
  SelectionAnchor,
} from "@neoread/core";
import { Check, GripVertical, Pencil, Sparkles, Trash2 } from "lucide-react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@neoread/ui/components/context-menu";
import { Button } from "@neoread/ui/components/button";
import {
  Popover,
  PopoverContent,
  PopoverTitle,
} from "@neoread/ui/components/popover";
import { PaperNoteRichEditor } from "./PaperNoteRichEditor";
import { LazyMessageMarkdown } from "./chat/LazyMessageMarkdown";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@neoread/ui/components/tooltip";
import {
  noteAnchors,
  ReadingPane,
  NoteWindow,
  type NoteAnchor,
} from "./readers/note-anchors";

import {
  canSaveDraft,
  isDraftBusy,
  isDraftDirty,
  type EditingDraft,
} from "./workspace/annotation-draft";

import {
  CARD_GAP,
  anchorRect,
  anchorKey,
  pinnedPlacement,
  position,
  savedLayout,
  type AnnotationCardLayout,
  type CardBox,
  type Placement,
} from "./annotation-placement";
import { useCardGesture } from "./useCardGesture";
export type { AnnotationCardLayout } from "./annotation-placement";

/** Adds or edits a note/question inside the annotation card. */
export type AnnotationNoteEditor = EditingDraft & {
  documentId: string;
  hidden?: boolean;
  onUploadingChange: (uploading: boolean) => void;
  canAnswer: boolean;
  onChange: (value: string) => void;
  onSave: () => void;
  onSaveAndAnswer: () => void;
  onClose: () => void;
};

function CardButton({
  label,
  children,
  variant = "ghost",
  disabled,
  onClick,
  onPointerDown,
  className,
}: {
  label: string;
  children: ReactNode;
  variant?: "ghost" | "default";
  disabled?: boolean;
  onClick?: () => void;
  onPointerDown?: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  className?: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="icon-sm"
            variant={variant}
            aria-label={label}
            disabled={disabled}
            onClick={onClick}
            onPointerDown={onPointerDown}
            className={className}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

const interactive = (target: EventTarget) =>
  target instanceof Element && !!target.closest("a, button, img");

const MIN_BOX: CardBox = { w: 64, h: 16 };
// Edges and corners straddle the border so outer-edge presses stay inside the
// handle; its interior drags the card.
const RESIZE_HANDLES = [
  ["n", "inset-x-2 -top-[3px] h-[7px] cursor-ns-resize"],
  ["s", "inset-x-2 -bottom-[3px] h-[7px] cursor-ns-resize"],
  ["e", "inset-y-2 -right-[3px] w-2 cursor-ew-resize"],
  ["w", "inset-y-2 -left-[3px] w-2 cursor-ew-resize"],
  ["nw", "-top-[3px] -left-[3px] size-[11px] cursor-nwse-resize"],
  ["se", "-right-[3px] -bottom-[3px] size-[11px] cursor-nwse-resize"],
  ["ne", "-top-[3px] -right-[3px] size-[11px] cursor-nesw-resize"],
  ["sw", "-bottom-[3px] -left-[3px] size-[11px] cursor-nesw-resize"],
] as const;

/**
 * Notes of one highlight, zoomed with the document. Pressing the interior
 * drags the card, edges resize it, and a double click edits the note under the
 * pointer. A resized card fits its text to the box.
 */
function NoteCard({
  notes,
  place,
  opacity,
  dismissible,
  onEdit,
  onDelete,
  onMoved,
  onHold,
  onDismiss,
  onPointerEnter,
  onPointerLeave,
}: {
  notes: Annotation[];
  place: Placement;
  opacity: number;
  /** Hover cards close on outside press; always-shown cards stay. */
  dismissible: boolean;
  onEdit: (annotation: Annotation, card: DOMRect) => void;
  onDelete?: (annotation: Annotation) => void;
  /** A pinned card was dragged or resized; hover cards keep no layout. */
  onMoved?: (layout: AnnotationCardLayout) => void;
  /** A drag, resize or menu began; hover cards then stay until dismissed. */
  onHold?: () => void;
  onDismiss?: () => void;
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
}) {
  const [delta, setDelta] = useState({ x: 0, y: 0 });
  // A dropped hover card stays where it landed.
  const [dropped, setDropped] = useState<{ left: number; top: number }>();
  const [resized, setResized] = useState<CardBox>();
  /** The note the open context menu acts on. */
  const [menuNote, setMenuNote] = useState<Annotation>();
  const { scale } = place;
  const size = place.kind === "hover" ? undefined : place.box;
  const container = place.kind === "hover" ? undefined : place.anchor.container;
  const topRight = place.kind === "reflow";
  const at = place.kind === "pdf" ? place.at : undefined;
  const key =
    place.kind === "hover"
      ? anchorKey(place.beside)
      : topRight
        ? "reflow"
        : `pdf:${at?.x}:${at?.y}:${scale}:${size?.w}:${size?.h}`;
  const [resizing, setResizing] = useState(false);
  const [placed, setPlaced] = useState(key);
  if (placed !== key) {
    setPlaced(key);
    setResizing(false);
    setDropped(undefined);
    setResized(undefined);
    setDelta({ x: 0, y: 0 });
  }
  const box = resized ?? size;
  const dragged = useRef(false);
  const gesture = useCardGesture(key);
  const popup = useRef<HTMLDivElement>(null);

  // The popup mounts after this component, so fit once its content exists.
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  const text = notes.map((note) => note.note).join("\n");
  // The largest font whose wrapped text still fits the box.
  useLayoutEffect(() => {
    const element = content;
    if (!element || resizing) return;
    if (!box) {
      element.style.fontSize = "";
      return;
    }
    const fits = (font: number) => {
      element.style.fontSize = `${font}px`;
      return (
        element.scrollHeight <= element.clientHeight &&
        element.scrollWidth <= element.clientWidth
      );
    };
    let low = 6,
      high = 96;
    for (let step = 0; step < 10; step++) {
      const middle = (low + high) / 2;
      if (fits(middle)) low = middle;
      else high = middle;
    }
    element.style.fontSize = `${low}px`;
  }, [content, box?.w, box?.h, text, resizing]);

  const press = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || interactive(event.target)) return;
    const card = event.currentTarget;
    const handle =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>("[data-resize]")
        : null;
    const edge = handle?.dataset.resize || "";
    const before = delta;
    const start = card.getBoundingClientRect();
    const from = { w: start.width / scale, h: start.height / scale };
    let next: CardBox | undefined;
    dragged.current = false;
    gesture(event, {
      handle: handle ?? card,
      threshold: handle ? 0 : 3,
      start() {
        dragged.current = true;
        if (edge) setResizing(true);
        onHold?.();
      },
      finish(cancelled) {
        setResizing(false);
        if (cancelled) {
          setDelta(before);
          setDropped(dropped);
          setResized(resized);
          return;
        }
        const rect = card.getBoundingClientRect();
        if (place.kind === "hover") {
          setDropped({ left: rect.left, top: rect.top });
          setDelta({ x: 0, y: 0 });
        }
        const layout = savedLayout(place, rect.left, rect.top, next);
        if (layout) onMoved?.(layout);
      },
      move(x, y) {
        if (!edge) {
          setDelta({ x: before.x + x, y: before.y + y });
          return;
        }
        let { w, h } = from,
          { left, top } = start;
        if (edge.includes("e")) w = Math.max(MIN_BOX.w, from.w + x / scale);
        if (edge.includes("w")) {
          w = Math.max(MIN_BOX.w, from.w - x / scale);
          left = start.right - w * scale;
        }
        if (edge.includes("s")) h = Math.max(MIN_BOX.h, from.h + y / scale);
        if (edge.includes("n")) {
          h = Math.max(MIN_BOX.h, from.h - y / scale);
          top = start.bottom - h * scale;
        }
        next = { w, h };
        setResized(next);
        // A reflowed card hangs from its bottom-right corner.
        if (topRight)
          setDelta({
            x: before.x + left + w * scale - start.right,
            y: before.y + top + h * scale - start.bottom,
          });
        else if (at)
          setDelta({
            x: before.x + left - start.left,
            y: before.y + top - start.top,
          });
        else {
          setDelta({ x: 0, y: 0 });
          setDropped({ left, top });
        }
      },
    });
  };
  const click = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (dragged.current) {
      dragged.current = false;
      return;
    }
    if (event.detail !== 2 || interactive(event.target)) return;
    const id =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>("[data-note-id]")?.dataset.noteId
        : undefined;
    const annotation = notes.find((note) => note.id === id);
    if (annotation) onEdit(annotation, popup.current!.getBoundingClientRect());
  };
  return (
    <Popover
      open
      onOpenChange={(next) => {
        if (next) return;
        if (dismissible) onDismiss?.();
      }}
    >
      <PopoverContent
        ref={popup}
        container={container}
        // Pinned anchors and cards share the same scrolled coordinate space.
        disableAnchorTracking={!!container}
        {...position(place, delta, dropped)}
        initialFocus={false}
        finalFocus={false}
        // `zoom` scales size, text and padding with the document.
        style={{ zoom: scale, opacity, width: box?.w, height: box?.h }}
        // The popup's transition duration would otherwise animate `width`,
        // `height`, `zoom` and position, lagging behind resizes and PDF zoom.
        // Pinned cards mount as their marker scrolls into view; an open
        className={`pointer-events-auto relative cursor-grab px-1 py-0.5 transition-none select-none active:cursor-grabbing ${container ? "data-open:animate-none" : ""} ${box ? "" : "max-h-[min(30rem,80vh)] w-max max-w-[min(18rem,calc(100vw-2rem))]"}`}
        data-annotation-preview=""
        onPointerDown={press}
        onClick={click}
        onPointerEnter={onPointerEnter}
        onPointerLeave={onPointerLeave}
      >
        <PopoverTitle className="sr-only">批注</PopoverTitle>
        <ContextMenu
          onOpenChange={(open) => {
            if (open) onHold?.();
          }}
        >
          <ContextMenuTrigger
            render={<div ref={setContent} />}
            onContextMenu={(event) => {
              const id =
                event.target instanceof Element
                  ? event.target.closest<HTMLElement>("[data-note-id]")?.dataset
                      .noteId
                  : undefined;
              setMenuNote(notes.find((note) => note.id === id) ?? notes[0]);
            }}
            // Safe centering splits leftover width and height evenly yet falls
            // back to the start on overflow, so the fit's scroll checks stay
            // accurate. The single grid column spans the widest note, keeping
            // separators equal.
            className={`min-h-0 min-w-0 flex-1 ${box ? "grid place-content-center-safe overflow-hidden [overflow-wrap:anywhere]" : "overflow-x-hidden overflow-y-auto"}`}
          >
            {notes.map((annotation) => (
              <div
                key={annotation.id}
                data-note-id={annotation.id}
                className="border-b pb-2 last:border-0 last:pb-0"
              >
                <LazyMessageMarkdown
                  content={annotation.note}
                  animated={false}
                  literalHtml
                  noteImages
                />
              </div>
            ))}
          </ContextMenuTrigger>
          <ContextMenuContent data-annotation-preview="">
            <ContextMenuItem
              onClick={() =>
                menuNote &&
                onEdit(menuNote, popup.current!.getBoundingClientRect())
              }
            >
              <Pencil />
              编辑
            </ContextMenuItem>
            {onDelete && (
              <ContextMenuItem
                variant="destructive"
                onClick={() => menuNote && onDelete(menuNote)}
              >
                <Trash2 />
                删除
              </ContextMenuItem>
            )}
          </ContextMenuContent>
        </ContextMenu>
        {RESIZE_HANDLES.map(([edge, position]) => (
          <div
            key={edge}
            aria-hidden="true"
            data-resize={edge}
            className={`absolute touch-none ${position}`}
          />
        ))}
      </PopoverContent>
    </Popover>
  );
}

// Floating cards preview notes on highlights and edit them in place.
export function AnnotationHoverCard({
  target,
  annotations,
  editor,
  onEdit,
  onDelete,
  alwaysShow = false,
  opacity = 0.8,
  layouts = {},
  onLayout,
}: {
  target: ReaderAnnotationTarget | null;
  annotations: Annotation[];
  editor?: AnnotationNoteEditor | null;
  onEdit: (annotation: Annotation, anchor: SelectionAnchor) => void;
  /** Removes the annotation a card's menu deletes. */
  onDelete?: (annotation: Annotation) => void;
  /**
   * Show cards without hovering: pinned to the original PDF page, and at a
   * default place in reflowed and translated text.
   */
  alwaysShow?: boolean;
  opacity?: number;
  /**
   * Remembered card layouts; positions apply on the PDF page only. Older
   * versions may have stored malformed or extra values.
   */
  layouts?: Record<string, AnnotationCardLayout>;
  onLayout?: (id: string, layout: AnnotationCardLayout) => void;
}) {
  const { pane, active = true } = useContext(ReadingPane) ?? {};
  const [shown, setShown] = useState<ReaderAnnotationTarget | null>(null);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const inside = useRef(false);
  // A dragged card stays until dismissed, not until pointer leave.
  const pinned = useRef(false);
  const cancel = () => clearTimeout(timer.current);
  const close = () => {
    cancel();
    inside.current = false;
    pinned.current = false;
    setShown(null);
  };
  const leave = () => {
    cancel();
    if (pinned.current) return;
    timer.current = setTimeout(() => setShown(null), 600);
  };
  useEffect(() => {
    cancel();
    if (!active) {
      close();
      return;
    }
    if (target) {
      timer.current = setTimeout(() => setShown(target), 50);
    } else if (!inside.current) leave();
    return cancel;
  }, [target, active]);
  useEffect(() => {
    const interrupt = (event: Event) => {
      if (
        event.target instanceof Element &&
        (event.target.closest("[data-annotation-preview]") ||
          (pane?.current &&
            !pane.current.contains(event.target) &&
            !event.target.contains(pane.current)))
      )
        return;
      close();
    };
    window.addEventListener("scroll", interrupt, true);
    window.addEventListener("resize", interrupt);
    return () => {
      cancel();
      window.removeEventListener("scroll", interrupt, true);
      window.removeEventListener("resize", interrupt);
    };
  }, [pane]);
  // Pinned cards are page content and scroll with it; scrolling only mounts
  // and unmounts cards as their annotations come near the view.
  const [always, setAlways] = useState<
    { annotation: Annotation; anchor: NoteAnchor }[]
  >([]);
  useLayoutEffect(() => {
    if (!alwaysShow || !pane?.current) {
      setAlways([]);
      return;
    }
    const anchors = noteAnchors(pane.current);
    let visible: NoteWindow;
    let frame = 0;
    const measure = () => {
      frame = 0;
      visible = new NoteWindow();
      const cards = annotations.flatMap((annotation) => {
        if (!annotation.note.trim() || annotation.id === editor?.annotationId)
          return [];
        const anchor = anchors.find(annotation.id, visible);
        return anchor ? [{ annotation, anchor }] : [];
      });
      anchors.syncWidths();
      setAlways(cards);
    };
    measure();
    const rerender = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    const scrolled = (event: Event) => {
      if (event.target instanceof Element && visible.crossed(event.target))
        rerender();
    };
    const unsubscribe = anchors.subscribe(rerender);
    window.addEventListener("scroll", scrolled, {
      capture: true,
      passive: true,
    });
    window.addEventListener("resize", rerender);
    return () => {
      unsubscribe();
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", scrolled, true);
      window.removeEventListener("resize", rerender);
    };
  }, [alwaysShow, pane, annotations, editor?.annotationId]);

  const anchor = editor?.anchor;
  const key = editor?.draftId;
  const [placed, setPlaced] = useState(key);
  if (placed !== key) {
    setPlaced(key);
    setOffset({ x: 0, y: 0 });
  }

  const covered = new Set(always.map(({ annotation }) => annotation.id));
  const notes =
    active && !editor && shown
      ? annotations.filter(
          (a) =>
            shown.ids.includes(a.id) && a.note.trim() && !covered.has(a.id),
        )
      : [];

  const edit = (annotation: Annotation, card: DOMRect) => {
    close();
    // Editing opens above the annotation's first line, like its hover card;
    // the card's own position is only a fallback (image notes, other panels).
    const start = pane?.current
      ? noteAnchors(pane.current)
          .find(annotation.id)
          ?.start?.getBoundingClientRect()
      : undefined;
    onEdit(annotation, {
      x: card.left - 13,
      top: start ? start.top : card.top,
      bottom: (start ? start.top : card.top) + 1,
      ...(start && { first: start.top }),
    });
  };

  const gesture = useCardGesture(editor?.hidden ? undefined : key);
  const drag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    gesture(event, {
      handle: event.currentTarget,
      move: (x, y) => setOffset({ x: offset.x + x, y: offset.y + y }),
      finish: (cancelled) => {
        if (cancelled) setOffset(offset);
      },
    });
  };
  const grip = (
    <CardButton
      label="拖动"
      onPointerDown={drag}
      className="cursor-grab touch-none active:cursor-grabbing"
    >
      <GripVertical className="size-3.5" />
    </CardButton>
  );

  const canSave = !!editor && canSaveDraft(editor);
  const title = editor
    ? editor.kind === "question"
      ? editor.annotationId
        ? "编辑问题"
        : "提问"
      : editor.originalText.trim()
        ? "编辑批注"
        : "添加批注"
    : "批注";

  return (
    <>
      {always.map(({ annotation, anchor }) => (
        <NoteCard
          key={annotation.id}
          notes={[annotation]}
          place={pinnedPlacement(anchor, layouts?.[annotation.id])}
          opacity={opacity}
          dismissible={false}
          onEdit={edit}
          onDelete={onDelete}
          onMoved={(layout) => onLayout?.(annotation.id, layout)}
        />
      ))}
      {shown && notes.length > 0 && (
        <NoteCard
          key={shown.ids.join(",")}
          notes={notes}
          place={{ kind: "hover", beside: shown.anchor, scale: 1 }}
          opacity={opacity}
          dismissible
          onEdit={edit}
          onDelete={
            onDelete &&
            ((annotation) => {
              close();
              onDelete(annotation);
            })
          }
          onHold={() => {
            pinned.current = true;
            cancel();
          }}
          onDismiss={close}
          onPointerEnter={() => {
            inside.current = true;
            cancel();
          }}
          onPointerLeave={() => {
            inside.current = false;
            leave();
          }}
        />
      )}
      <Popover
        open={!!editor}
        onOpenChange={(next, details) => {
          if (next || !editor || isDraftBusy(editor)) return;
          // Moving focus to another command does not cancel the editor.
          if (details.reason !== "escape-key") {
            if (isDraftDirty(editor) || details.reason !== "outside-press")
              return;
            const target = details.event.target;
            if (
              target instanceof Element &&
              target.closest('button, [role="toolbar"]')
            )
              return;
          }
          editor.onClose();
        }}
      >
        {editor && anchor && (
          <PopoverContent
            anchor={
              anchor.first === undefined
                ? anchorRect(anchor)
                : anchorRect({
                    x: anchor.x,
                    top: anchor.first,
                    bottom: anchor.bottom,
                  })
            }
            side="top"
            align="start"
            sideOffset={CARD_GAP}
            initialFocus={false}
            finalFocus={false}
            hidden={editor.hidden}
            style={{ translate: `${offset.x}px ${offset.y}px` }}
            className="max-h-[min(30rem,80vh)] w-96 max-w-[calc(100vw-2rem)] overflow-y-auto transition-none"
            data-annotation-preview=""
          >
            <PopoverTitle className="sr-only">{title}</PopoverTitle>
            <div
              onKeyDownCapture={(event) => {
                if (
                  (event.target as Element).closest("[data-note-math-editor]")
                )
                  return;
                if (
                  event.key === "Enter" &&
                  (event.metaKey || event.ctrlKey) &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  event.stopPropagation();
                  if (canSave) editor.onSave();
                }
              }}
            >
              <PaperNoteRichEditor
                key={editor.draftId}
                documentId={editor.documentId}
                body={editor.text}
                disabled={editor.saving}
                ariaLabel={title}
                placeholder={
                  editor.kind === "question" ? "想弄清楚什么？" : "批注内容…"
                }
                autoFocus
                className="annotation-markdown-editor"
                diagnosticScope="annotation_note"
                onChange={editor.onChange}
                onUploadingChange={editor.onUploadingChange}
                leading={grip}
                toolbarPlacement="bottom"
                actions={
                  <>
                    {editor.kind === "question" && !editor.annotationId && (
                      <CardButton
                        label="保存并让 AI 回答"
                        disabled={!canSave || !editor.canAnswer}
                        onClick={editor.onSaveAndAnswer}
                      >
                        <Sparkles className="size-3.5" />
                      </CardButton>
                    )}
                    <CardButton
                      label="保存"
                      variant="default"
                      className="rounded-full"
                      disabled={!canSave}
                      onClick={editor.onSave}
                    >
                      <Check className="size-3.5" />
                    </CardButton>
                  </>
                }
              />
            </div>
          </PopoverContent>
        )}
      </Popover>
    </>
  );
}
