// A stand-in for react-pdf in every test: no pdf.js, no worker, no canvas.
// Pages are plain text layers built from setPdfPages(), with the same class
// names and callbacks the viewer relies on.

import { useEffect, type ReactNode } from "react";

let pages: string[][] = [["A sample page."]];
export const rendered: number[] = [];
/** Every render of a page, with the width it was drawn at (react-pdf redraws when either changes). */
export const renders: { page: number; width: number | undefined }[] = [];

/** The pages the fake PDF has: each page is its text-layer spans, in order. */
export function setPdfPages(next: string[][]) {
  pages = next;
}

export function resetPdf() {
  pages = [["A sample page."]];
  rendered.length = 0;
  renders.length = 0;
}

export const pdfjs = { GlobalWorkerOptions: { workerSrc: "" } };

type DocumentProps = {
  file: { data: Uint8Array } | null;
  onLoadSuccess?: (pdf: { numPages: number }) => void;
  onLoadError?: (error: Error) => void;
  children?: ReactNode;
};

export function Document({ file, onLoadSuccess, onLoadError, children }: DocumentProps) {
  useEffect(() => {
    if (!file) return;
    if (new TextDecoder().decode(file.data).startsWith("%PDF")) onLoadSuccess?.({ numPages: pages.length });
    else onLoadError?.(new Error("Invalid PDF structure"));
  }, [file]); // eslint-disable-line react-hooks/exhaustive-deps
  return <div className="react-pdf__Document">{children}</div>;
}

type PageProps = { pageNumber: number; width?: number; onRenderTextLayerSuccess?: () => void; className?: string };

export function Page({ pageNumber, width, onRenderTextLayerSuccess }: PageProps) {
  useEffect(() => {
    rendered.push(pageNumber);
    renders.push({ page: pageNumber, width });
    onRenderTextLayerSuccess?.();
  }, [pageNumber, width]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="react-pdf__Page" data-page-number={pageNumber}>
      <div className="react-pdf__Page__textContent">
        {(pages[pageNumber - 1] ?? []).map((text, index) => (
          <span key={index} role="presentation">
            {text}
          </span>
        ))}
      </div>
    </div>
  );
}
