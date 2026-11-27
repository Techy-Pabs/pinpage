import { useState } from "react";
import type { Citation, Overview } from "../api";
import { ROW, SegmentRow, TEXT_BUTTON, WaitingRow } from "./AnswerSheet";
import { AlertIcon } from "./TextField";

/** What the overview entry shows. */
export type OverviewView =
  | { kind: "ready"; overview: Overview }
  | { kind: "writing" }
  /** retry: unavailable or missing (POST retry); reload: it couldn't be fetched (GET again) */
  | { kind: "not_ready"; action: "retry" | "reload" }
  /** Still writing after the polling limit */
  | { kind: "stalled" }
  | { kind: "hidden" };

/** An overview line can cite many passages (a section line cites every
    subsection it covers). Its margin shows one mark per page instead: the
    first citation there, so the marks never stack far below the line. */
export function onePerPage(citations: Citation[]): Citation[] {
  const seen = new Set<number>();
  return citations.filter((citation) => !seen.has(citation.page_start) && seen.add(citation.page_start));
}

export const OVERVIEW_HEADING = "What this handbook covers";
export const NOT_READY_LINE = "An overview of this handbook isn't ready.";
export const STALLED_LINE = "Still writing the overview.";

type Props = {
  view: OverviewView;
  openMark: string | null;
  onOpenMark: (key: string, citation: Citation) => void;
  /** Try again (retry or reload) or Check again */
  onTryAgain: () => void;
  busy: boolean;
  error: string | null;
};

/** The overview at the top of a new conversation: one entry on the sheet,
    its points marked in the margin like an answer's sentences. */
export function OverviewEntry({ view, openMark, onOpenMark, onTryAgain, busy, error }: Props) {
  const [sectionsOpen, setSectionsOpen] = useState(false);

  if (view.kind === "hidden") return null;

  if (view.kind === "not_ready" || view.kind === "stalled") {
    return (
      <div className={ROW} data-overview={view.kind === "stalled" ? "stalled" : "not_ready"}>
        <div />
        <div className="flex flex-col items-start pb-2">
          <p className="flex flex-wrap items-center gap-x-2 text-body text-ink-muted">
            <span>{view.kind === "stalled" ? STALLED_LINE : NOT_READY_LINE}</span>
            <button type="button" disabled={busy} onClick={onTryAgain} className={`${TEXT_BUTTON} text-body font-medium`}>
              {view.kind === "stalled" ? "Check again" : "Try again"}
            </button>
          </p>
          {error && (
            <p role="alert" className="flex items-start gap-2 text-small text-ink">
              <span className="text-examiner">
                <AlertIcon />
              </span>
              {error}
            </p>
          )}
        </div>
      </div>
    );
  }

  return (
    <section aria-labelledby="overview-heading" data-overview={view.kind} className="flex flex-col pb-4">
      <div className={ROW}>
        <div />
        <h2 id="overview-heading" className="pt-2 text-heading text-ink">
          {OVERVIEW_HEADING}
        </h2>
      </div>

      {view.kind === "writing" && (
        <div role="status">
          <WaitingRow label="Writing an overview…" />
        </div>
      )}

      {view.kind === "ready" && (
        <>
          <div className="pt-1">
            {view.overview.points.map((point, index) => (
              <div key={index} className="pt-2">
                <SegmentRow
                  segment={{ text: point.text, citations: onePerPage(point.citations) }}
                  segmentKey={`overview:point:${index}`}
                  openMark={openMark}
                  onOpenMark={onOpenMark}
                />
              </div>
            ))}
          </div>

          {view.overview.sections.length > 0 && (
            <>
              <div className={ROW}>
                <div />
                <div className="pt-2">
                  <button
                    type="button"
                    aria-expanded={sectionsOpen}
                    aria-controls="overview-sections"
                    onClick={() => setSectionsOpen((open) => !open)}
                    className={`${TEXT_BUTTON} text-body font-medium`}
                  >
                    {sectionsOpen ? "Hide the sections" : "See each section"}
                  </button>
                </div>
              </div>
              <div id="overview-sections" hidden={!sectionsOpen}>
                {view.overview.sections.map((section, index) => (
                  <div key={index} className="pt-2">
                    <SegmentRow
                      lead={[section.number, section.title].filter(Boolean).join(" ")}
                      segment={{ text: section.text, citations: onePerPage(section.citations) }}
                      segmentKey={`overview:section:${index}`}
                      openMark={openMark}
                      onOpenMark={onOpenMark}
                    />
                  </div>
                ))}
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}
