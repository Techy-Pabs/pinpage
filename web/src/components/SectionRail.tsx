import type { Conversation, PinpageDocument, Section } from "../api";
import { TickIcon } from "./icons";

type RailProps = {
  id: string;
  document: PinpageDocument;
  sections: Section[] | null;
  sectionsError: string | null;
  conversations: Conversation[];
  /** A conversation id, or "new" (NEW) for a new conversation */
  activeConversation: string | null;
  canAsk: boolean;
  onSummarise: (section: Section) => void;
  onNewConversation: () => void;
  onOpenConversation: (id: string) => void;
  className?: string;
};

/** The left rail: the document's page count and status, its numbered
    sections (each with Summarise), and your conversations with it. */
export function SectionRail({
  id,
  document,
  sections,
  sectionsError,
  conversations,
  activeConversation,
  canAsk,
  onSummarise,
  onNewConversation,
  onOpenConversation,
  className = "",
}: RailProps) {
  const body = (sections ?? []).filter((section) => section.kind === "body");

  return (
    <aside id={id} aria-label="Sections and conversations" className={`flex flex-col gap-6 ${className}`}>
      <p className="flex items-center gap-3 text-body text-ink-muted">
        <span className="tabular">
          {document.page_count} {document.page_count === 1 ? "page" : "pages"}
        </span>
        <span className="flex items-center gap-1.5 text-ink">
          <span className="text-cover">
            <TickIcon />
          </span>
          Ready
        </span>
      </p>

      <section aria-labelledby={`${id}-sections`} className="flex flex-col gap-1">
        <h2 id={`${id}-sections`} className="text-heading text-ink">
          Sections
        </h2>
        {sections === null && !sectionsError && <p className="text-small text-ink-muted">Loading sections…</p>}
        {sectionsError && <p className="text-small text-examiner">{sectionsError}</p>}
        {sections !== null && body.length === 0 && (
          <p className="text-small text-ink-muted">No numbered sections were found in this document.</p>
        )}
        <ol className="flex flex-col">
          {body.map((section, index) => (
            <li
              key={`${section.start_page}-${index}`}
              className="flex items-start justify-between gap-2 border-b border-rule py-1.5 last:border-b-0"
              style={{ paddingLeft: `${(Math.min(section.level, 4) - 1) * 12}px` }}
            >
              <span className="min-w-0 py-1.5 text-body text-ink">
                {section.number && <span className="mr-1.5 tabular text-ink-muted">{section.number}</span>}
                <span className="break-words">{section.title}</span>
              </span>
              <button
                type="button"
                disabled={!canAsk}
                onClick={() => onSummarise(section)}
                aria-label={`Summarise ${section.number ? `section ${section.number}, ` : ""}${section.title}`}
                className="inline-flex h-11 shrink-0 items-center px-1 text-small font-medium text-ballpoint underline disabled:cursor-not-allowed disabled:opacity-40"
              >
                Summarise
              </button>
            </li>
          ))}
        </ol>
      </section>

      <section aria-labelledby={`${id}-conversations`} className="flex flex-col gap-2">
        <h2 id={`${id}-conversations`} className="text-heading text-ink">
          Conversations
        </h2>
        <button
          type="button"
          onClick={onNewConversation}
          className="inline-flex h-11 items-center justify-center rounded-sheet border border-ballpoint bg-sheet px-4 text-body font-semibold text-ballpoint transition-colors duration-150 hover:bg-ballpoint-tint"
        >
          New conversation
        </button>
        {conversations.length > 0 && (
          <ul className="flex flex-col">
            {conversations.map((conversation) => {
              const current = activeConversation === conversation.id;
              return (
                <li key={conversation.id}>
                  <button
                    type="button"
                    aria-current={current ? "true" : undefined}
                    onClick={() => onOpenConversation(conversation.id)}
                    className={`flex min-h-11 w-full items-center rounded-sheet px-2 py-2 text-left text-body text-ink hover:bg-ballpoint-tint ${
                      current ? "bg-ballpoint-tint font-medium" : ""
                    }`}
                  >
                    <span className="line-clamp-2 break-words">{conversation.title}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </aside>
  );
}
