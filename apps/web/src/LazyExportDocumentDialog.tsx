import { lazy, Suspense, type ComponentProps } from "react";

const Dialog = lazy(() =>
  import("./ExportDocumentDialog").then(({ ExportDocumentDialog }) => ({
    default: ExportDocumentDialog,
  })),
);

export function LazyExportDocumentDialog(props: ComponentProps<typeof Dialog>) {
  return (
    <Suspense fallback={null}>
      <Dialog {...props} />
    </Suspense>
  );
}
