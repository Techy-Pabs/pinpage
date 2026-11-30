import { useState, type ReactNode } from "react";
import { answerLines, groupLabel, groupSections, markGroups, pageMark, workedLines, type Segment } from "../answer";
import type { Citation, ClosestSection, Message } from "../api";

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
  onOpenMark: (key: string, citations: Citation[]) => void;
  onAskAgain: (question: string, key: string) => void;
  /** A closest section under a not found answer: open its page and fill the box */
  onClosestSection: (section: ClosestSection) => void;
  asking: boolean;
  children?: ReactNode;
};

/** The ruled margin grid: 88 px (56 px on a phone), the margin rule, then the text. */
export const ROW = "grid grid-cols-[56px_minmax(0,1fr)] gap-x-[14px] md:grid-cols-[88px_minmax(0,1fr)] md:gap-x-6";
// The margin column; its rule is one line down the whole sheet (see AnswerSheet)
const MARGIN = "";
/** The margin rule: 1 px, unbroken, at the margin column's right edge. */
export const RULED =
  "relative before:pointer-events-none before:absolute before:inset-y-0 before:left-[55px] before:w-px before:bg-margin-rule md:before:left-[87px]";

/** The answer sheet: each question in ballpoint, each answer sentence with
    its examiner's marks in the margin. Everything is plain text. */
/** Underlined ballpoint text buttons, 44 px tall (DESIGN.md: text buttons). */
export const TEXT_BUTTON =
  "inline-flex min-h-11 items-center text-left text-ballpoint underline decoration-ballpoint/40 underline-offset-[3px] transition-colors duration-150 hover:decoration-ballpoint disabled:cursor-not-allowed disabled:opacity-40";

/** The waiting line: "…" in the margin, the words, and the 2 px line. */
export function WaitingRow({ label }: { label: string }) {
  return (
    <div className={ROW} aria-busy="true">
      <div className={`${MARGIN} pt-3 pr-2.5 text-right text-mark text-waiting`}>
        <span aria-hidden="true">…</span>
      </div>
      <div className="pt-3">
        <span className="flex w-56 max-w-full flex-col gap-1.5">
          <span className="text-body font-medium text-waiting">{label}</span>
          <span aria-hidden="true" className="relative block h-0.5 w-full overflow-hidden bg-rule">
            <span className="absolute inset-y-0 left-0 w-1/3 bg-waiting motion-safe:animate-waiting" />
          </span>
        </span>
      </div>
    </div>
  );
}

/** "4 Leave policy, p. 10", or "Leave policy, p. 10" without a number. */
function closestLabel(section: ClosestSection): string {
  return `${section.number ? `${section.number} ` : ""}${section.title}, p. ${section.page}`;
}

export function AnswerSheet({ entries, openMark, onOpenMark, onAskAgain, onClosestSection, asking, children }: SheetProps) {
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
            <Answer
              answer={entry.answer}
              entryKey={entry.key}
              openMark={openMark}
              onOpenMark={onOpenMark}
              onClosestSection={onClosestSection}
            />
          )}
          {entry.kind === "pending" && <WaitingRow label={entry.label} />}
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
  onOpenMark: (key: string, citations: Citation[]) => void;
  onClosestSection: (section: ClosestSection) => void;
};

function Answer({ answer, entryKey, openMark, onOpenMark, onClosestSection }: AnswerProps) {
  if (answer.outcome === "not_found") {
    const closest = answer.closest_sections ?? [];
    return (
      <div className={ROW} data-outcome="not_found">
        <div className={`${MARGIN} pt-3 pr-2.5 text-right text-mark font-normal text-ink-muted`}>No page</div>
        <div className="flex flex-col items-start pt-3">
          <p className="max-w-answer text-answer-phone break-words whitespace-pre-wrap text-ink-muted md:text-answer">
            {answer.content}
          </p>
          {closest.length > 0 && (
            <div className="mt-3 flex flex-col items-start">
              <p id={`${entryKey}-closest`} className="text-small font-medium text-ink-muted">
                Closest sections:
              </p>
              <ul aria-labelledby={`${entryKey}-closest`} className="flex flex-col items-start">
                {closest.map((section) => (
                  <li key={`${section.number}:${section.title}:${section.page}`}>
                    <button
                      type="button"
                      onClick={() => onClosestSection(section)}
                      aria-label={`Open page ${section.page} and ask for a summary of ${
                        section.number ? `section ${section.number}` : section.title
                      }`}
                      className={`${TEXT_BUTTON} text-body font-medium tabular`}
                    >
                      {closestLabel(section)}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (answer.mode === "worked") {
    return <WorkedAnswer answer={answer} entryKey={entryKey} openMark={openMark} onOpenMark={onOpenMark} />;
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

/** "p. 10" on one line. A range may wrap where a narrow margin needs it:
    after "pp." ("pp." above "10–11" in the phone's 56 px margin, whose 6 px
    padding to the rule leaves room for "10–11"), and on a phone after the
    dash too ("100–" above "101") when the pages have three digits. */
function PageMark({ citation }: { citation: Citation }) {
  if (citation.page_start === citation.page_end) {
    return <span className="whitespace-nowrap">{pageMark(citation)}</span>;
  }
  return (
    <>
      <span className="whitespace-nowrap">pp.</span>{" "}
      {/* A line may break after the dash; above phone width the pages stay together */}
      <span className="md:whitespace-nowrap">
        {citation.page_start}–{citation.page_end}
      </span>
    </>
  );
}

type SegmentRowProps = {
  segment: Segment;
  /** Shown on its own line above the text: an overview section's name, a worked-out result's label */
  lead?: string;
  leadClassName?: string;
  /** Inline before the text: a step's number, "Not covered:" */
  before?: ReactNode;
  /** Replaces the text's colour or weight: muted for a fact from the question, SemiBold for a result */
  textClassName?: string;
  segmentKey: string;
  openMark: string | null;
  onOpenMark: (key: string, citations: Citation[]) => void;
};

/** One sentence (or run of text) and its marks: one per page, with every
    section the sentence cites there. Hovering or focusing a mark tints that
    mark and the sentence together. */
export function SegmentRow({
  segment, lead, leadClassName = "font-semibold", before, textClassName = "text-ink", segmentKey, openMark, onOpenMark,
}: SegmentRowProps) {
  const [active, setActive] = useState(false);
  const tint = active ? "bg-examiner-tint" : "";

  return (
    <div className={ROW}>
      <div className={`${MARGIN} flex flex-col items-end`}>
        {markGroups(segment.citations).map((group, index) => {
          const key = `${segmentKey}:${index}`;
          const open = openMark === key;
          const [citation] = group.citations;
          const names = groupSections(group);
          return (
            <button
              key={key}
              type="button"
              aria-label={groupLabel(group)}
              aria-pressed={open}
              title={group.citations.map((c) => c.snippet).join("\n\n")}
              onClick={() => onOpenMark(key, group.citations)}
              onMouseEnter={() => setActive(true)}
              onMouseLeave={() => setActive(false)}
              onFocus={() => setActive(true)}
              onBlur={() => setActive(false)}
              className={`group/mark flex w-[calc(100%-1px)] min-h-11 flex-col items-end justify-center rounded-l-sheet py-1 pr-1.5 pl-0.5 text-right md:pr-2.5 md:pl-1 transition-colors duration-150 hover:bg-examiner-tint focus-visible:bg-examiner-tint ${
                open ? "bg-examiner-tint" : ""
              }`}
            >
              <span
                className={`text-mark text-examiner tabular group-hover/mark:underline group-focus-visible/mark:underline ${
                  open ? "underline" : ""
                }`}
              >
                <PageMark citation={citation} />
              </span>
              {/* Every section on that page, wrapping between them, never inside one */}
              <span className="block max-w-full text-mark-section text-ink-muted tabular">
                {names.map((name, n) => (
                  <span key={name}>
                    <span className="inline-block max-w-full truncate align-bottom">
                      {name}
                      {n < names.length - 1 ? "," : ""}
                    </span>
                    {n < names.length - 1 ? " " : ""}
                  </span>
                ))}
              </span>
            </button>
          );
        })}
      </div>
      <p
        className={`max-w-answer self-start rounded-sheet py-1 text-answer-phone break-words whitespace-pre-wrap transition-colors duration-150 md:text-answer ${textClassName} ${tint}`}
      >
        {lead && <span className={`block ${leadClassName}`}>{lead}</span>}
        {before}
        {segment.text}
      </p>
    </div>
  );
}

/** A worked-out answer: the rules it uses, the facts from the question, each
    calculation numbered on its own line, and the result ruled off like a
    total under a sum, labelled with the sections it was worked out from. */
function WorkedAnswer({ answer, entryKey, openMark, onOpenMark }: Omit<AnswerProps, "onClosestSection">) {
  const lines = workedLines(answer.content, answer.citations);
  return (
    <div data-outcome="answered" data-mode="worked">
      {lines.map((line, index) => {
        const rows = line.segments.map((segment, part) => {
          const key = `${entryKey}:${index}:${part}`;
          const first = part === 0;
          const shared = { segment, segmentKey: key, openMark, onOpenMark };
          switch (line.kind) {
            case "step":
              return (
                <SegmentRow
                  key={key}
                  {...shared}
                  textClassName="text-ink tabular"
                  before={
                    first ? (
                      <>
                        <span aria-hidden="true" className="mr-2 inline-block min-w-4 text-small text-ink-muted tabular">
                          {line.label}
                        </span>
                        <span className="sr-only">Step {line.label}: </span>
                      </>
                    ) : undefined
                  }
                />
              );
            case "from_question":
              return (
                <SegmentRow
                  key={key}
                  {...shared}
                  textClassName="text-ink-muted"
                  before={first ? <span className="font-semibold">From your question: </span> : undefined}
                />
              );
            case "unchecked":
              return <SegmentRow key={key} {...shared} textClassName="text-ink-muted" />;
            case "not_covered":
              return (
                <SegmentRow
                  key={key}
                  {...shared}
                  before={first ? <span className="font-semibold">Not covered: </span> : undefined}
                />
              );
            case "conclusion":
              return (
                <SegmentRow
                  key={key}
                  {...shared}
                  lead={first ? (line.label ?? undefined) : undefined}
                  leadClassName="text-small font-semibold text-ink-muted"
                  textClassName="font-semibold text-ink"
                />
              );
            default:
              return <SegmentRow key={key} {...shared} />;
          }
        });
        if (line.kind === "conclusion") {
          return (
            <div key={index} className="pt-3" data-worked="conclusion">
              <div className={ROW}>
                <div />
                <div aria-hidden="true" className="max-w-answer border-t border-ink" />
              </div>
              <div className="pt-2">{rows}</div>
            </div>
          );
        }
        return (
          <div key={index} className={index === 0 ? "pt-3" : "pt-2"} data-worked={line.kind}>
            {rows}
          </div>
        );
      })}
    </div>
  );
}
