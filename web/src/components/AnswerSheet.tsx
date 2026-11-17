import { useState, type ReactNode } from "react";
import { answerLines, markLabel, pageMark, sectionMark, type Segment } from "../answer";
import type { Citation, Message } from "../api";

/** What the sheet shows, oldest first. */
export type Entry =
  | { kind: "answered"; key: string; question: Message; answer: Message }
  | { kind: "pending"; key: string; question: string; label: string }
  | { kind: "failed"; key: string; question: string; reason: "unavailable" | "network" };

export const UNAVAILABLE_NOTE =
  "No answer came back this time. Your question is kept and wasn't counted against today's limit.";
export const NETWORK_NOTE =
  "Pinpage couldn't be reached before an answer came back. Check your connection and ask again. If an answer was saved meanwhile, it appears when you reopen this conversation.";

type SheetProps = {
  entries: Entry[];
  /** The mark whose page is open (3b's viewer reads it) */
  openMark: string | null;
  onOpenMark: (key: string, citation: Citation) => void;
  onAskAgain: (question: string, key: string) => void;
  asking: boolean;
  children?: ReactNode;
};

/** The ruled margin grid: 88 px (56 px on a phone), the margin rule, then the text. */
const ROW = "grid grid-cols-[56px_minmax(0,1fr)] gap-x-[14px] md:grid-cols-[88px_minmax(0,1fr)] md:gap-x-6";
// The margin column; its rule is one line down the whole sheet (see AnswerSheet)
const MARGIN = "";
/** The margin rule: 1 px, unbroken, at the margin column's right edge. */
export const RULED =
  "relative before:pointer-events-none before:absolute before:inset-y-0 before:left-[55px] before:w-px before:bg-margin-rule md:before:left-[87px]";

/** The answer sheet: each question in ballpoint, each answer sentence with
    its examiner's marks in the margin. Everything is plain text. */
export function AnswerSheet({ entries, openMark, onOpenMark, onAskAgain, asking, children }: SheetProps) {
  if (entries.length === 0 && !children) return null;
  return (
    <div className={`flex flex-col ${RULED}`}>
      {entries.map((entry) => (
        <section key={entry.key} aria-label="Question and answer" className="flex flex-col pb-4">
          <div className={ROW}>
            <div className={MARGIN} />
            <p className="pt-6 text-question-phone break-words whitespace-pre-wrap text-ballpoint md:text-question">
              {entry.kind === "answered" ? entry.question.content : entry.question}
            </p>
          </div>
          {entry.kind === "answered" && entry.answer.retrieval_query && (
            <div className={ROW}>
              <div className={MARGIN} />
              <p className="pt-1 text-small text-ink-muted">Searched for: {entry.answer.retrieval_query}</p>
            </div>
          )}
          {entry.kind === "answered" && (
            <Answer answer={entry.answer} entryKey={entry.key} openMark={openMark} onOpenMark={onOpenMark} />
          )}
          {entry.kind === "pending" && (
            <div className={ROW} aria-busy="true">
              <div className={`${MARGIN} pt-3 pr-2.5 text-right text-mark text-waiting`}>
                <span aria-hidden="true">…</span>
              </div>
              <div className="pt-3">
                <span className="flex w-56 max-w-full flex-col gap-1.5">
                  <span className="text-body font-medium text-waiting">{entry.label}</span>
                  <span aria-hidden="true" className="relative block h-0.5 w-full overflow-hidden bg-rule">
                    <span className="absolute inset-y-0 left-0 w-1/3 bg-waiting motion-safe:animate-waiting" />
                  </span>
                </span>
              </div>
            </div>
          )}
          {entry.kind === "failed" && (
            <div className={ROW}>
              <div className={MARGIN} />
              <div className="flex flex-col items-start gap-2 pt-3">
                <p className="max-w-answer text-body text-ink">
                  {entry.reason === "unavailable" ? UNAVAILABLE_NOTE : NETWORK_NOTE}
                </p>
                <button
                  type="button"
                  disabled={asking}
                  onClick={() => onAskAgain(entry.question, entry.key)}
                  className="inline-flex h-11 items-center rounded-sheet border border-ballpoint bg-sheet px-4 text-body font-semibold text-ballpoint transition-colors duration-150 hover:bg-ballpoint-tint disabled:cursor-not-allowed disabled:opacity-40"
                >
                  Ask again
                </button>
              </div>
            </div>
          )}
        </section>
      ))}
      {children}
    </div>
  );
}

type AnswerProps = {
  answer: Message;
  entryKey: string;
  openMark: string | null;
  onOpenMark: (key: string, citation: Citation) => void;
};

function Answer({ answer, entryKey, openMark, onOpenMark }: AnswerProps) {
  if (answer.outcome === "not_found") {
    return (
      <div className={ROW} data-outcome="not_found">
        <div className={`${MARGIN} pt-3 pr-2.5 text-right text-mark font-normal text-ink-muted`}>No page</div>
        <p className="max-w-answer pt-3 text-answer-phone break-words whitespace-pre-wrap text-ink-muted md:text-answer">
          {answer.content}
        </p>
      </div>
    );
  }

  const lines = answerLines(answer.content, answer.citations);
  return (
    <div data-outcome="answered" data-mode={answer.mode ?? undefined}>
      {lines.map((segments, line) => (
        <div key={line} className={line === 0 ? "pt-3" : "pt-2"}>
          {segments.map((segment, index) => (
            <SegmentRow
              key={index}
              segment={segment}
              segmentKey={`${entryKey}:${line}:${index}`}
              openMark={openMark}
              onOpenMark={onOpenMark}
            />
          ))}
        </div>
      ))}
    </div>
  );
}

type SegmentRowProps = {
  segment: Segment;
  segmentKey: string;
  openMark: string | null;
  onOpenMark: (key: string, citation: Citation) => void;
};

/** One sentence (or run of text) and its marks. Hovering or focusing a mark
    tints that mark and the sentence together. */
function SegmentRow({ segment, segmentKey, openMark, onOpenMark }: SegmentRowProps) {
  const [active, setActive] = useState(false);
  const tint = active ? "bg-examiner-tint" : "";

  return (
    <div className={ROW}>
      <div className={`${MARGIN} flex flex-col items-end`}>
        {segment.citations.map((citation, index) => {
          const key = `${segmentKey}:${index}`;
          const open = openMark === key;
          return (
            <button
              key={key}
              type="button"
              aria-label={markLabel(citation)}
              aria-pressed={open}
              title={citation.snippet}
              onClick={() => onOpenMark(key, citation)}
              onMouseEnter={() => setActive(true)}
              onMouseLeave={() => setActive(false)}
              onFocus={() => setActive(true)}
              onBlur={() => setActive(false)}
              className={`group/mark flex w-[calc(100%-1px)] min-h-11 flex-col items-end justify-center rounded-l-sheet py-1 pr-2.5 pl-1 text-right transition-colors duration-150 hover:bg-examiner-tint focus-visible:bg-examiner-tint ${
                open ? "bg-examiner-tint" : ""
              }`}
            >
              <span
                className={`text-mark whitespace-nowrap text-examiner tabular group-hover/mark:underline group-focus-visible/mark:underline ${
                  open ? "underline" : ""
                }`}
              >
                {pageMark(citation)}
              </span>
              <span className="block max-w-full truncate text-mark-section text-ink-muted tabular">
                {sectionMark(citation)}
              </span>
            </button>
          );
        })}
      </div>
      <p
        className={`max-w-answer self-start rounded-sheet py-1 text-answer-phone break-words whitespace-pre-wrap text-ink transition-colors duration-150 md:text-answer ${tint}`}
      >
        {segment.text}
      </p>
    </div>
  );
}
