// Keep the viewer and its CSS out of cover rendering and PDF export.
import "pdfjs-dist/web/pdf_viewer.css";

export {
  EventBus,
  PDFFindController,
  PDFLinkService,
  type PDFPageView,
  PDFViewer,
} from "pdfjs-dist/web/pdf_viewer.mjs";
