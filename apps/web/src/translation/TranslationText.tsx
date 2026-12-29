import { blockImageLayout, type ImageRenderer } from "./block-images";
import { memo } from "react";
import { blockImageURL } from "@neoread/api";
import { BlockActions } from "../BlockActions";
import { ErrorBoundary } from "../ErrorBoundary";
import { paragraphTools } from "./paragraph-tools";
import { BlockImage } from "./blocks/BlockImage";
import type { PreviewImage } from "./blocks/ImageLightbox";
import {
  defaultPolicy,
  resolveBlockPresentation,
  type BlockPolicy,
} from "./blocks/presentation";
import { renderers, type RendererProps } from "./blocks/registry";

export { ReflowSource } from "./blocks/Sentences";

type TranslationTextProps = Omit<
  RendererProps,
  "view" | "image" | "imageStyle"
> & {
  policy?: BlockPolicy;
  documentId: string;
  retry: () => void;
  convertAsset?: () => void;
  renderImage?: ImageRenderer;
  onPreview?: (image: PreviewImage) => void;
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
  onPreview,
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
  const imageStyle =
    view.image || view.kind === "formula"
      ? blockImageLayout(block.bounds, pageRatio).style
      : undefined;
  const image =
    view.image && imageStyle ? (
      <BlockImage
        key={`${block.id}:${view.image}:${imageTheme ?? ""}`}
        src={blockImageURL(documentId, block.id, view.image)}
        alt={view.caption || block.text || block.label}
        render={renderImage}
        onPreview={
          view.kind === "figure" && !view.placeholder ? onPreview : undefined
        }
        id={block.id}
        style={imageStyle}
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
        <Renderer
          {...props}
          imageStyle={imageStyle}
          view={view}
          image={image}
        />
      )}
    </ErrorBoundary>
  );
});
