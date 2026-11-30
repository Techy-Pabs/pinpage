import "react-pdf/dist/Page/TextLayer.css";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Document, Page, pdfjs } from "react-pdf";
import { ApiError, getFileLink } from "../api";
import { findPassage } from "../passage";
import { PageNumberField } from "./PageNumberField";
import { AlertIcon } from "./TextField";

// pdf.js parses in a worker, served from this app's own origin
pdfjs.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString();

/** A link is refreshed this long before it expires (ms). */
export const LINK_MARGIN_MS = 30_000;

/** Width changes smaller than this (px) don't re-render the page. */
export const MIN_WIDTH_CHANGE = 4;

/** What to open: a page, and the snippets of the passages to mark on it (none
    for a page alone). id changes on every click, so the same mark can be opened again. */
export type ViewerTarget = { page: number; snippets: string[]; id: number };

type Bracket = { top: number; height: number; left: number };

type Phase =
  | { kind: "idle" }
  | { kind: "loading"; refreshing: boolean }
  | { kind: "ready" }
  | { kind: "failed"; reason: "storage" | "download" | "unreadable" | "not_ready" };

const FAILURE_TEXT: Record<Extract<Phase, { kind: "failed" }>["reason"], string> = {
  storage: "The PDF couldn't be fetched from storage. Try again in a moment.",
  download: "The PDF couldn't be downloaded. Check your connection and try again.",
  unreadable: "This PDF couldn't be shown here.",
  not_ready: "This document isn't ready yet, so its PDF can't be shown.",
};

class ViewerFailure extends Error {
  constructor(readonly reason: Extract<Phase, { kind: "failed" }>["reason"]) {
    super(reason);
  }
}

type PdfViewerProps = {
  documentId: string;
  pageCount: number;
  /** Start downloading the PDF (on a phone, only once it's first wanted) */
  load: boolean;
  target: ViewerTarget | null;
  onPageChange?: (page: number) => void;
  onAskAboutPage: (page: number) => void;
  className?: string;
  id?: string;
  panelProps?: Record<string, string>;
};

type Link = { url: string; expiresAt: number };

/** The original PDF, a page at a time, with the cited passage marked. The
    file is downloaded once from a signed storage link and kept in memory,
    so turning pages never needs the link again; an expired link is
    replaced before (or, after a 403, while) downloading. */
export function PdfViewer({
  documentId,
  pageCount,
  load,
  target,
  onPageChange,
  onAskAboutPage,
  className = "",
  id,
  panelProps,
}: PdfViewerProps) {
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [bytes, setBytes] = useState<Uint8Array | null>(null);
  const [numPages, setNumPages] = useState<number | null>(null);
  const [page, setPage] = useState(1);
  const [mark, setMark] = useState<{ page: number; snippets: string[] } | null>(null);
  const [brackets, setBrackets] = useState<Bracket[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const [width, setWidth] = useState(400);

  const link = useRef<Link | null>(null);
  const controller = useRef<AbortController | null>(null);
  const pageBox = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);

  const count = numPages ?? pageCount;
  // pdf.js takes ownership of the bytes it is given: a copy each time the file is set
  const file = useMemo(() => (bytes ? { data: bytes.slice() } : null), [bytes]);

  // --- Downloading -------------------------------------------------------------------------------

  async function freshLink(signal: AbortSignal): Promise<Link> {
    try {
      const fresh = await getFileLink(documentId, signal);
      link.current = { url: fresh.url, expiresAt: Date.now() + fresh.expires_in * 1000 };
      return link.current;
    } catch (error) {
      if (error instanceof ApiError && error.code === "document_not_ready") throw new ViewerFailure("not_ready");
      if (error instanceof ApiError && (error.code === "aborted" || error.status === 401)) throw error;
      throw new ViewerFailure("storage");
    }
  }

  async function fetchFile(url: string, signal: AbortSignal): Promise<Response> {
    try {
      // Straight to storage: no Authorization header, the signed link is the permission
      return await fetch(url, { signal });
    } catch (error) {
      if (signal.aborted) throw error;
      throw new ViewerFailure("download");
    }
  }

  const download = useCallback(async () => {
    controller.current?.abort();
    const current = new AbortController();
    controller.current = current;
    const { signal } = current;
    setPhase({ kind: "loading", refreshing: false });
    try {
      let held = link.current;
      if (!held || Date.now() > held.expiresAt - LINK_MARGIN_MS) held = await freshLink(signal);
      let response = await fetchFile(held.url, signal);
      if (response.status === 403) {
        // The link expired on the way: one new link, one more try
        setPhase({ kind: "loading", refreshing: true });
        held = await freshLink(signal);
        response = await fetchFile(held.url, signal);
      }
      if (!response.ok) throw new ViewerFailure("download");
      const data = new Uint8Array(await response.arrayBuffer());
      if (signal.aborted) return;
      setBytes(data);
      setPhase({ kind: "ready" });
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) return; // sent to sign in
      setPhase({ kind: "failed", reason: error instanceof ViewerFailure ? error.reason : "download" });
    }
    // documentId is the only input; freshLink and fetchFile read it through the closure
  }, [documentId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    // Starting the download is the effect's job; it says "loading" first, so it starts once
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (load && phase.kind === "idle") void download();
  }, [load, phase.kind, download]);

  useEffect(() => () => controller.current?.abort(), []);

  // --- Fitting the page to the column -------------------------------------------------------------
  //
  // The frame keeps its scrollbar's space (scrollbar-gutter: stable), so a
  // scrollbar appearing doesn't narrow it. Without that, a page that only
  // just overflows looped: scrollbar, narrower page, no scrollbar, wider
  // page, every frame. Changes of a few pixels are ignored too, so nothing
  // else can start that loop.

  useEffect(() => {
    const element = frame.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      const available = Math.floor(entry.contentRect.width);
      if (available <= 0) return;
      setWidth((current) => (Math.abs(available - current) < MIN_WIDTH_CHANGE ? current : available));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // --- Going to a page, and marking the passage ----------------------------------------------------

  const go = useCallback(
    (next: number) => {
      const clamped = Math.min(Math.max(1, next), Math.max(1, count));
      setPage(clamped);
      setMark(null);
      setBrackets([]);
      setNote(null);
    },
    [count],
  );

  // A new target each click, even for the same page: opened in the same render
  const [openedTarget, setOpenedTarget] = useState<number | null>(null);
  if (target && target.id !== openedTarget) {
    setOpenedTarget(target.id);
    const opened = Math.min(Math.max(1, target.page), Math.max(1, count));
    setPage(opened);
    setMark(target.snippets.length ? { page: opened, snippets: target.snippets } : null);
    setBrackets([]);
    setNote(null);
  }

  useEffect(() => onPageChange?.(page), [page, onPageChange]);

  /** Marks each passage on the rendered page, with its own bracket, or says
      which couldn't be found. Run when the page's text layer is ready, and
      again when the mark changes. */
  const applyMark = useCallback(() => {
    const box = pageBox.current;
    if (!box) return;
    for (const marked of box.querySelectorAll(".pin-passage")) marked.classList.remove("pin-passage");
    const layer = box.querySelector(".react-pdf__Page__textContent");
    if (!mark || mark.page !== page || !layer) return;

    const spans = Array.from(layer.querySelectorAll("span")).filter((span) => span.children.length === 0);
    const texts = spans.map((span) => span.textContent ?? "");
    const origin = box.getBoundingClientRect();
    const placed: Bracket[] = [];
    let topmost: { top: number; span: HTMLElement } | null = null;
    for (const snippet of new Set(mark.snippets)) {
      const found = findPassage(texts, snippet);
      if (!found) continue;
      const marked = spans.slice(found.first, found.last + 1);
      for (const span of marked) span.classList.add("pin-passage");
      const rects = marked.map((span) => span.getBoundingClientRect());
      const top = Math.min(...rects.map((rect) => rect.top)) - origin.top;
      const bottom = Math.max(...rects.map((rect) => rect.bottom)) - origin.top;
      // Just left of the marked lines, not at the page edge (PDFs have their own margins)
      const left = Math.max(2, Math.min(...rects.map((rect) => rect.left)) - origin.left - 12);
      placed.push({ top, height: Math.max(bottom - top, 12), left });
      if (marked[0] && (!topmost || top < topmost.top)) topmost = { top, span: marked[0] };
    }
    const wanted = new Set(mark.snippets).size;
    setBrackets(placed);
    if (placed.length === 0) {
      setNote(`Page ${page} is open. The quoted ${wanted === 1 ? "passage" : "passages"} couldn't be pinpointed on it.`);
      return;
    }
    setNote(
      placed.length < wanted
        ? `Page ${page} is open. ${wanted - placed.length} of the ${wanted} quoted passages couldn't be pinpointed on it.`
        : null,
    );
    // The highest passage on the page comes into view
    topmost?.span.scrollIntoView?.({ block: "center", behavior: "smooth" });
  }, [mark, page]);

  useEffect(() => {
    // Marking reads the rendered text layer (outside React), then shows the brackets it measured
    // eslint-disable-next-line react-hooks/set-state-in-effect
    applyMark();
  }, [applyMark]);

  // --- The viewer ---------------------------------------------------------------------------------

  const busy = phase.kind === "loading" || phase.kind === "idle";

  return (
    <section
      id={id}
      aria-label="PDF viewer"
      className={`flex flex-col rounded-sheet bg-sheet shadow-sheet ${className}`}
      {...panelProps}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-rule px-3 py-2">
        <button
          type="button"
          aria-label="Previous page"
          disabled={page <= 1}
          onClick={() => go(page - 1)}
          className="inline-flex size-11 items-center justify-center rounded-sheet text-ballpoint hover:bg-ballpoint-tint disabled:cursor-not-allowed disabled:opacity-40"
        >
          <ChevronIcon direction="left" />
        </button>
        <PageNumberField page={page} count={count} onGo={go} />
        <button
          type="button"
          aria-label="Next page"
          disabled={page >= count}
          onClick={() => go(page + 1)}
          className="inline-flex size-11 items-center justify-center rounded-sheet text-ballpoint hover:bg-ballpoint-tint disabled:cursor-not-allowed disabled:opacity-40"
        >
          <ChevronIcon direction="right" />
        </button>
        <button
          type="button"
          onClick={() => onAskAboutPage(page)}
          className="ml-auto inline-flex h-11 items-center px-1 text-body font-medium text-ballpoint underline"
        >
          Ask about this page
        </button>
      </div>

      {note && (
        <p role="status" className="border-b border-rule px-4 py-2 text-small text-ink-muted">
          {note}
        </p>
      )}

      <div ref={frame} className="min-h-[20rem] overflow-y-auto [scrollbar-gutter:stable] md:max-h-[calc(100dvh-10rem)]">
        {busy && (
          <div className="flex flex-col gap-1.5 px-5 py-8" role="status">
            <span className="text-body font-medium text-waiting">
              {phase.kind === "loading" && phase.refreshing ? "Getting a fresh link…" : "Opening the PDF…"}
            </span>
            <span aria-hidden="true" className="relative block h-0.5 w-40 overflow-hidden bg-rule">
              <span className="absolute inset-y-0 left-0 w-1/3 bg-waiting motion-safe:animate-waiting" />
            </span>
          </div>
        )}

        {phase.kind === "failed" && (
          <div className="flex flex-col items-start gap-3 px-5 py-8">
            <p className="flex items-start gap-2 text-body text-ink">
              <span className="text-examiner">
                <AlertIcon />
              </span>
              <span>{FAILURE_TEXT[phase.reason]}</span>
            </p>
            {phase.reason !== "not_ready" && phase.reason !== "unreadable" && (
              <button
                type="button"
                onClick={() => void download()}
                className="inline-flex h-11 items-center rounded-sheet border border-ballpoint bg-sheet px-4 text-body font-semibold text-ballpoint hover:bg-ballpoint-tint"
              >
                Try again
              </button>
            )}
          </div>
        )}

        {phase.kind === "ready" && file && (
          <Document
            // The loading, error and onLoadError props below, not Suspense (react-pdf 11's default)
            suspense={false}
            file={file}
            onLoadSuccess={({ numPages: pages }) => setNumPages(pages)}
            onLoadError={() => setPhase({ kind: "failed", reason: "unreadable" })}
            loading={<PageSkeleton />}
            error={null}
          >
            <div ref={pageBox} className="relative py-3 pr-2 pl-4">
              <Page
                pageNumber={page}
                width={Math.max(200, width - 24)}
                renderAnnotationLayer={false}
                renderTextLayer
                onRenderTextLayerSuccess={applyMark}
                loading={<PageSkeleton />}
                error={<p className="px-1 py-8 text-body text-ink-muted">This page couldn't be shown.</p>}
                className="shadow-panel"
              />
              {brackets.map((bracket, index) => (
                <span
                  key={index}
                  aria-hidden="true"
                  data-testid="passage-bracket"
                  className="pointer-events-none absolute w-1.5 border-y-2 border-l-2 border-examiner"
                  style={{ top: `${bracket.top}px`, height: `${bracket.height}px`, left: `${bracket.left}px` }}
                />
              ))}
              {brackets.length > 0 && (
                <span className="sr-only">
                  {brackets.length === 1
                    ? "The cited passage is marked on this page."
                    : `The ${brackets.length} cited passages are marked on this page.`}
                </span>
              )}
            </div>
          </Document>
        )}
      </div>
    </section>
  );
}

function PageSkeleton() {
  return <div aria-hidden="true" className="aspect-[1/1.414] w-full bg-desk motion-safe:animate-pulse" />;
}

function ChevronIcon({ direction }: { direction: "left" | "right" }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4" fill="none">
      <path
        d={direction === "left" ? "M10 3.5 5.5 8l4.5 4.5" : "M6 3.5 10.5 8 6 12.5"}
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
