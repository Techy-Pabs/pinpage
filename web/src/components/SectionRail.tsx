import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import type { Conversation, PinpageDocument, Section } from "../api";
import { BinIcon, TickIcon } from "./icons";
import { AlertIcon } from "./TextField";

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
  /** Deletes it; rejects with an Error whose message says why it couldn't */
  onDeleteConversation: (id: string) => Promise<void>;
  /** The conversation waiting for an answer, which can't be deleted until it comes */
  busyConversation: string | null;
  className?: string;
};

/** Where focus goes once the rail has rendered again. */
type FocusNext =
  | { kind: "delete"; id: string } // back to a row's delete button (Keep it)
  | { kind: "after"; id: string; index: number }; // the row that takes a deleted one's place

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
  onDeleteConversation,
  busyConversation,
  className = "",
}: RailProps) {
  const body = (sections ?? []).filter((section) => section.kind === "body");
  const [confirming, setConfirming] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const openButtons = useRef(new Map<string, HTMLButtonElement>());
  const deleteButtons = useRef(new Map<string, HTMLButtonElement>());
  const newButton = useRef<HTMLButtonElement>(null);
  const focusNext = useRef<FocusNext | null>(null);

  // Focus after a confirm closes, once the list shows the change
  useEffect(() => {
    const next = focusNext.current;
    if (!next || confirming !== null) return;
    if (next.kind === "delete") {
      focusNext.current = null;
      deleteButtons.current.get(next.id)?.focus();
      return;
    }
    if (conversations.some((conversation) => conversation.id === next.id)) return; // not gone yet
    focusNext.current = null;
    const after = conversations[next.index] ?? conversations[next.index - 1];
    (after ? openButtons.current.get(after.id) : newButton.current)?.focus();
  }, [conversations, confirming]);

  function ask(id: string) {
    setDeleteError(null);
    setConfirming(id);
  }

  function keep(id: string) {
    setConfirming(null);
    setDeleteError(null);
    focusNext.current = { kind: "delete", id };
  }

  async function remove(id: string) {
    const index = conversations.findIndex((conversation) => conversation.id === id);
    setDeleting(true);
    setDeleteError(null);
    try {
      await onDeleteConversation(id);
      focusNext.current = { kind: "after", id, index };
      setConfirming(null);
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : "Something went wrong. Try again.");
    } finally {
      setDeleting(false);
    }
  }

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
          ref={newButton}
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
              if (confirming === conversation.id) {
                return (
                  <li key={conversation.id}>
                    <ConfirmDelete
                      title={conversation.title}
                      deleting={deleting}
                      error={deleteError}
                      onDelete={() => void remove(conversation.id)}
                      onKeep={() => keep(conversation.id)}
                    />
                  </li>
                );
              }
              return (
                <li key={conversation.id} className="flex items-start gap-1">
                  <button
                    ref={(element) => {
                      if (element) openButtons.current.set(conversation.id, element);
                      else openButtons.current.delete(conversation.id);
                    }}
                    type="button"
                    aria-current={current ? "true" : undefined}
                    onClick={() => onOpenConversation(conversation.id)}
                    className={`flex min-h-11 min-w-0 flex-1 items-center rounded-sheet px-2 py-2 text-left text-body text-ink hover:bg-ballpoint-tint ${
                      current ? "bg-ballpoint-tint font-medium" : ""
                    }`}
                  >
                    <span className="line-clamp-2 break-words">{conversation.title}</span>
                  </button>
                  <button
                    ref={(element) => {
                      if (element) deleteButtons.current.set(conversation.id, element);
                      else deleteButtons.current.delete(conversation.id);
                    }}
                    type="button"
                    aria-label={`Delete conversation: ${conversation.title}`}
                    title="Delete conversation"
                    disabled={busyConversation === conversation.id || confirming !== null}
                    onClick={() => ask(conversation.id)}
                    className="inline-flex size-11 shrink-0 items-center justify-center rounded-sheet text-ink-muted transition-colors duration-150 hover:bg-desk hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <BinIcon />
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

type ConfirmDeleteProps = {
  title: string;
  deleting: boolean;
  error: string | null;
  onDelete: () => void;
  onKeep: () => void;
};

/** The inline delete confirm: the row itself asks, no modal. Keep it is
    focused first, so a stray Enter keeps the conversation; Escape keeps it too. */
function ConfirmDelete({ title, deleting, error, onDelete, onKeep }: ConfirmDeleteProps) {
  const keepButton = useRef<HTMLButtonElement>(null);
  const questionId = useId();

  useEffect(() => {
    keepButton.current?.focus();
  }, []);

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === "Escape" && !deleting) onKeep();
  }

  return (
    <div
      role="group"
      aria-labelledby={questionId}
      onKeyDown={onKeyDown}
      className="flex flex-col gap-3 rounded-sheet bg-examiner-tint px-3 py-3"
    >
      <p className="line-clamp-2 break-words text-small text-ink-muted">{title}</p>
      <p id={questionId} className="text-body text-ink">
        <span className="font-semibold">Delete this conversation?</span> Its questions and answers are removed. This
        can't be undone.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={onDelete}
          disabled={deleting}
          className="inline-flex h-11 items-center rounded-sheet bg-examiner px-4 text-body font-semibold text-sheet transition-opacity duration-150 hover:bg-examiner/90 disabled:cursor-not-allowed disabled:opacity-40"
        >
          {deleting ? "Deleting…" : "Delete conversation"}
        </button>
        <button
          ref={keepButton}
          type="button"
          onClick={onKeep}
          disabled={deleting}
          className="inline-flex h-11 items-center justify-center rounded-sheet border border-ballpoint bg-sheet px-4 text-body font-semibold text-ballpoint transition-colors duration-150 hover:bg-ballpoint-tint disabled:cursor-not-allowed disabled:opacity-40"
        >
          Keep it
        </button>
      </div>
      {error && (
        <p className="flex items-start gap-1.5 text-small text-examiner">
          <AlertIcon />
          <span>{error}</span>
        </p>
      )}
    </div>
  );
}
