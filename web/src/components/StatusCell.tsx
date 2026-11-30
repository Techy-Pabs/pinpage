import type { PinpageDocument } from "../api";
import { stageLabel } from "../stages";
import { TickIcon } from "./icons";
import { AlertIcon } from "./TextField";

/** The waiting state: its words in the waiting colour over a 2 px moving line. */
export function Waiting({ label }: { label: string }) {
  return (
    <span className="flex w-40 flex-col gap-1.5">
      <span className="text-body font-medium text-waiting">{label}</span>
      <span aria-hidden="true" className="relative block h-0.5 w-full overflow-hidden bg-rule">
        <span className="absolute inset-y-0 left-0 w-1/3 bg-waiting motion-safe:animate-waiting" />
      </span>
    </span>
  );
}

/** Ready (a tick), processing (its stage), or failed (the API's reason). */
/** A ready document the current AI can't search yet (needs_reembedding). */
export const NEEDS_PREPARING = "Needs preparing again";
export const NEEDS_PREPARING_NOTE = "It was prepared with an earlier model. Try again to prepare it for questions.";

export function StatusCell({ document }: { document: PinpageDocument }) {
  if (document.status === "ready" && document.needs_reembedding) {
    return (
      <span className="flex max-w-[18rem] flex-col gap-0.5">
        <span className="text-body font-medium text-waiting">{NEEDS_PREPARING}</span>
        <span className="text-small text-ink-muted">{NEEDS_PREPARING_NOTE}</span>
      </span>
    );
  }
  if (document.status === "ready") {
    return (
      <span className="flex items-center gap-1.5 text-body text-ink">
        <span className="text-cover">
          <TickIcon />
        </span>
        Ready
      </span>
    );
  }
  if (document.status === "processing") {
    return <Waiting label={stageLabel(document.stage)} />;
  }
  return (
    <span className="flex max-w-[18rem] flex-col gap-0.5">
      <span className="flex items-center gap-1.5 text-body font-medium text-examiner">
        <AlertIcon />
        Failed
      </span>
      <span className="text-small text-examiner">
        {document.error_message ?? "Pinpage couldn't prepare this document."}
      </span>
    </span>
  );
}
