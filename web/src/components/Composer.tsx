import { forwardRef, type FormEvent, type KeyboardEvent } from "react";
import { MAX_QUESTION_LENGTH, type Usage } from "../api";

type ComposerProps = {
  value: string;
  onChange: (value: string) => void;
  onAsk: () => void;
  asking: boolean;
  /** Set when today's questions are used up: the box is disabled and this says why */
  limitNote: string | null;
  usage: Usage | null;
};

/** The question box at the foot of the sheet, aligned to the answer column.
    Enter asks; Shift+Enter starts a new line. */
export const Composer = forwardRef<HTMLTextAreaElement, ComposerProps>(function Composer(
  { value, onChange, onAsk, asking, limitNote, usage },
  ref,
) {
  const blocked = limitNote !== null;
  const canSend = !asking && !blocked && value.trim().length > 0;
  const left = usage ? Math.max(0, usage.questions_per_day - usage.questions_used_today) : null;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (canSend) onAsk();
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (canSend) onAsk();
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-2 border-t border-rule pt-5 pl-[70px] md:pl-[112px]">
      {limitNote && (
        <p role="status" className="max-w-answer rounded-sheet bg-desk px-3 py-2.5 text-body text-ink">
          {limitNote}
        </p>
      )}
      <label htmlFor="question" className="sr-only">
        Your question
      </label>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
        <textarea
          ref={ref}
          id="question"
          rows={2}
          maxLength={MAX_QUESTION_LENGTH}
          disabled={blocked}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder="Ask about this handbook, a page or a section"
          aria-describedby="question-usage question-wait"
          className="min-h-11 w-full resize-y rounded-sheet border border-field bg-sheet px-3 py-2.5 text-field text-ink transition-colors duration-150 hover:border-ink disabled:cursor-not-allowed disabled:bg-desk disabled:opacity-60"
        />
        <button
          type="submit"
          disabled={!canSend}
          aria-busy={asking || undefined}
          className="inline-flex h-11 shrink-0 items-center justify-center rounded-sheet bg-ballpoint px-6 text-body font-semibold text-sheet transition-colors duration-150 hover:bg-ballpoint/90 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-ballpoint"
        >
          {asking ? "Asking…" : "Ask"}
        </button>
      </div>
      <p id="question-usage" className="text-small text-ink-muted">
        {left === null ? (
          " "
        ) : (
          <>
            <span className="tabular">{left}</span> of <span className="tabular">{usage!.questions_per_day}</span>{" "}
            questions left today
          </>
        )}
      </p>
      <p id="question-wait" className="-mt-1.5 text-small text-ink-muted">
        Answers can take up to 40 seconds
      </p>
    </form>
  );
});
