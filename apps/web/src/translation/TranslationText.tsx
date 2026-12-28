import { blockRatio, type ImageRenderer } from "./block-images";
import { memo } from "react";
import { blockImageURL } from "@neoread/api";
import { BlockActions } from "../BlockActions";
import { ErrorBoundary } from "../ErrorBoundary";
import { paragraphTools } from "./paragraph-tools";
import { BlockImage } from "./blocks/BlockImage";
import {
  defaultPolicy,
  resolveBlockPresentation,
  type BlockPolicy,
} from "./blocks/presentation";
import { renderers, type RendererProps } from "./blocks/registry";

export { ReflowSource } from "./blocks/Sentences";

type TranslationTextProps = Omit<RendererProps, "view" | "image"> & {
  policy?: BlockPolicy;
  documentId: string;
  retry: () => void;
  convertAsset?: () => void;
  renderImage?: ImageRenderer;
  pageRatio?: number;
  imageTheme?: string;
  /** Reading panes use their shared hover capsule instead. */
  inlineTools?: boolean;
};

export const TranslationText = memo(function TranslationText({
  inlineTools = true,
  policy = defaultPolicy,
  documentId,
  renderImage,
  pageRatio,
  imageTheme,
  retry,
  convertAsset,
  ...props
}: TranslationTextProps) {
  const { block, translation } = props;
  const view = resolveBlockPresentation(block, translation, policy);
  const tools = inlineTools
    ? paragraphTools(view, { retry, convertAsset })
    : [];
  const Renderer = renderers[view.kind];
  const ratio = blockRatio(block.bounds, pageRatio);
  const image = view.image ? (
    <BlockImage
      key={`${block.id}:${view.image}:${imageTheme ?? ""}`}
      src={blockImageURL(documentId, block.id, view.image)}
      alt={view.caption || block.text || block.label}
      render={renderImage}
      id={block.id}
      ratio={ratio}
    />
  ) : null;
  return (
    <ErrorBoundary
      resetKey={translation}
      fallback={<p className="translation-warning">此段无法显示</p>}
    >
      {tools.length > 0 && (
        <div className="translation-inline-tools">
          <BlockActions
            block={block}
            onAction={() => {}}
            shared={false}
            tools={tools}
          />
        </div>
      )}
      {view.placeholder ? (
        image
      ) : (
        <Renderer {...props} ratio={ratio} view={view} image={image} />
      )}
    </ErrorBoundary>
  );
});
