import { lazy, Suspense, type ComponentProps } from "react";

const Markdown = lazy(() =>
  import("./MessageMarkdown").then(({ MessageMarkdown }) => ({
    default: MessageMarkdown,
  })),
);

export function LazyMessageMarkdown(props: ComponentProps<typeof Markdown>) {
  return (
    <Suspense
      fallback={
        <span className="whitespace-pre-wrap wrap-anywhere">
          {props.content}
        </span>
      }
    >
      <Markdown {...props} />
    </Suspense>
  );
}
