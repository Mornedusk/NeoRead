import { TaskSlot } from "../TaskSlot";
import { Ellipsis } from "lucide-react";
import { tone } from "../tone";
import { label } from "../shortcuts/shortcuts";

import { createPortal } from "react-dom";
import {
  ArrowLeft,
  PanelLeft,
  BookmarkPlus,
  Sparkles,
  Settings2,
  Type,
} from "lucide-react";

import {
  type Document as ReaderDocument,
  type ReaderTheme,
} from "@neoread/core";
import { Button } from "@neoread/ui/components/button";
import { Badge } from "@neoread/ui/components/badge";

import {
  Popover,
  PopoverTrigger,
  PopoverContent,
} from "@neoread/ui/components/popover";

import { toast } from "sonner";

import { type ReadingMode } from "../translation/reading-mode";

import { flushProgress } from "../progress";

import { ReadingTextControls } from "../ReadingTextControls";

import { AppearancePicker } from "../AppearancePicker";

import { IconButton } from "./IconButton";
import type { Dispatch, SetStateAction } from "react";
import type { useReaderNavigation } from "./useReaderNavigation";
import type { useReaderPanels } from "./useReaderPanels";
import type { useAnnotationActions } from "./useAnnotationActions";
export function WorkspaceToolbar({
  readerNavigation,
  readerPanels,
  annotationActions,
  onBack,
  setReadingToolbar,
  setSourceAutoCenterToolbar,
  theme,
  setTheme,
  readingMode,
  onSettings,
  doc,
}: {
  readerNavigation: ReturnType<typeof useReaderNavigation>;
  readerPanels: ReturnType<typeof useReaderPanels>;
  annotationActions: ReturnType<typeof useAnnotationActions>;
  onBack: () => void;
  setReadingToolbar: Dispatch<SetStateAction<HTMLDivElement | null>>;
  setSourceAutoCenterToolbar: Dispatch<SetStateAction<HTMLDivElement | null>>;
  theme: ReaderTheme;
  setTheme: (patch: Partial<ReaderTheme>) => void;
  readingMode: ReadingMode;
  onSettings: () => void;
  doc: ReaderDocument;
}) {
  const { returnLocation, referenceBusy, returnFromReference } =
    readerNavigation;
  const { bindings, right, setRight, tabsShown, tabHosts, left, setLeft } =
    readerPanels;
  const { annotate } = annotationActions;
  const back = () => {
    void flushProgress()
      .then(onBack)
      .catch((e) => toast.error(e.message));
  };
  const bookmark = (
    <IconButton label="添加书签" onClick={() => void annotate("bookmark")}>
      <BookmarkPlus {...tone("attention")} />
    </IconButton>
  );
  const settings = (
    <IconButton label="设置" onClick={onSettings}>
      <Settings2 />
    </IconButton>
  );
  const actions = (
    <div className="toolbar-actions">
      {returnLocation && (
        <Button
          variant="outline"
          size="sm"
          disabled={referenceBusy}
          aria-label="返回阅读位置"
          title={`返回阅读位置（${label(bindings.returnLocation)}）`}
          onClick={() => void returnFromReference()}
        >
          <ArrowLeft className="size-3" />
          <span className="reader-secondary">返回阅读位置</span>
        </Button>
      )}
      <div ref={setReadingToolbar} />
      <div className="reader-secondary">{bookmark}</div>
      <Popover>
        <PopoverTrigger
          render={
            <Button size="icon-sm" variant="ghost" aria-label="阅读外观" />
          }
        >
          <Type />
        </PopoverTrigger>
        <PopoverContent className="w-80">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-medium">阅读外观</h3>
            <div ref={setSourceAutoCenterToolbar} />
          </div>
          <div className="space-y-4">
            <AppearancePicker theme={theme} setTheme={setTheme} />
            <ReadingTextControls
              theme={theme}
              setTheme={setTheme}
              readingMode={readingMode}
            />
          </div>
        </PopoverContent>
      </Popover>
      <span className="toolbar-divider" />
      <IconButton
        label="Agent 与批注"
        active={right}
        expanded={right}
        onClick={() => setRight(!right)}
      >
        <Sparkles {...tone("agent")} />
      </IconButton>
      <div className="reader-secondary">{settings}</div>
      <Popover>
        <PopoverTrigger
          render={
            <Button
              className="reader-more"
              size="icon-sm"
              variant="ghost"
              aria-label="更多阅读操作"
            />
          }
        >
          <Ellipsis />
        </PopoverTrigger>
        <PopoverContent className="w-fit flex-row gap-1 p-1" align="end">
          {bookmark}
          {settings}
        </PopoverContent>
      </Popover>
    </div>
  );
  return tabsShown ? (
    <>
      {/* Background readers keep their controls mounted but out of layout,
              so the reading views keep a toolbar host. */}
      {tabHosts ? (
        createPortal(actions, tabHosts.actions)
      ) : (
        <div hidden>{actions}</div>
      )}
      {tabHosts &&
        createPortal(
          <IconButton
            label="目录与搜索"
            active={left}
            expanded={left}
            onClick={() => setLeft(!left)}
          >
            <PanelLeft />
          </IconButton>,
          tabHosts.nav,
        )}
    </>
  ) : (
    <header className="neoread-toolbar">
      <div className="neoread-title-group">
        <IconButton label="返回文献库" onClick={back}>
          <ArrowLeft />
        </IconButton>
        <IconButton
          label="目录与搜索"
          active={left}
          expanded={left}
          onClick={() => setLeft(!left)}
        >
          <PanelLeft {...tone("library")} />
        </IconButton>
        <span className="toolbar-divider" />
        <span className="neoread-title" title={doc.title}>
          {doc.title}
        </span>
        <Badge variant="secondary">{doc.type.toUpperCase()}</Badge>
      </div>
      {actions}
      {readerPanels.active && <TaskSlot placement="reader" />}
    </header>
  );
}
