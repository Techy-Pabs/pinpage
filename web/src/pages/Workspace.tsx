import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { suggestions, summariseRequest, waitLabel } from "../answer";
import {
  ApiError,
  askQuestion,
  getConversation,
  getDocument,
  getSections,
  getUsage,
  HOME,
  listConversations,
  startConversation,
  type Citation,
  type Conversation,
  type Message,
  type PinpageDocument,
  type Section,
  type Usage,
} from "../api";
import { AnswerSheet, RULED, type Entry } from "../components/AnswerSheet";
import { Composer } from "../components/Composer";
import { PdfViewer, type ViewerTarget } from "../components/PdfViewer";
import { SectionRail } from "../components/SectionRail";
import { AlertIcon } from "../components/TextField";
import { TopBar } from "../components/TopBar";
import { formatTime } from "../format";
import { useMediaQuery, WIDE } from "../useMediaQuery";

const NEW = "new";

/** A document prepared with an embedding model Pinpage no longer uses (needs_reembedding). */
const STALE_MESSAGE =
  "This document was prepared with an earlier model, so it can't be searched for answers yet. Try again from the library to prepare it again.";

type Notice = { message: string; libraryLink: boolean };

function messageOf(error: unknown): string {
  return error instanceof ApiError ? error.message : "Something went wrong. Try again.";
}

/** Pairs each question with its answer, oldest first. */
function entriesFrom(messages: Message[]): Entry[] {
  const entries: Entry[] = [];
  for (let i = 0; i < messages.length; i++) {
    const question = messages[i];
    const answer = messages[i + 1];
    if (question.role === "user" && answer?.role === "assistant") {
      entries.push({ kind: "answered", key: answer.id, question, answer });
      i++;
    }
  }
  return entries;
}

/** Plain words for screen readers: the answer without its markers. */
function spoken(answer: Message): string {
  return answer.content.replace(/\s*(?:\[\s*S\d+\s*\])+/gi, "");
}

function limitNoteFor(usage: Usage | null): string {
  const when = usage ? ` Questions return at ${formatTime(usage.resets_at)}.` : " Questions return at midnight UTC.";
  const count = usage ? `${usage.questions_per_day} ` : "";
  return `You've asked today's ${count}questions.${when} Pages and earlier answers still work.`;
}

/** The document workspace: the section rail and the answer sheet. The PDF
    viewer joins them on the right in slice 3b. */
export function WorkspacePage() {
  const { id: documentId = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const requested = params.get("c");

  const [document, setDocument] = useState<PinpageDocument | null>(null);
  const [pageError, setPageError] = useState<Notice | null>(null);
  const [sections, setSections] = useState<Section[] | null>(null);
  const [sectionsError, setSectionsError] = useState<string | null>(null);
  const [conversations, setConversations] = useState<Conversation[] | null>(null);
  const [usage, setUsage] = useState<Usage | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [local, setLocal] = useState<Entry[]>([]); // pending and failed questions
  const [loadingConversation, setLoadingConversation] = useState(false);
  const [question, setQuestion] = useState("");
  const [asking, setAsking] = useState(false);
  const [limitReached, setLimitReached] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [openMark, setOpenMark] = useState<{ key: string; citation: Citation } | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [railOpen, setRailOpen] = useState(false);
  // The PDF viewer: what to open, which page is showing, and (on a phone) the tabs
  const wide = useMediaQuery(WIDE);
  const [tab, setTab] = useState<"answers" | "page">("answers");
  const [target, setTarget] = useState<ViewerTarget | null>(null);
  const [viewerPage, setViewerPage] = useState<number | null>(null);
  const [pdfWanted, setPdfWanted] = useState(false);
  const [focusComposer, setFocusComposer] = useState(0);
  const targetId = useRef(0);
  const viewer = useRef<HTMLDivElement>(null);

  const askController = useRef<AbortController | null>(null);
  const createdHere = useRef<string | null>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const localKey = useRef(0);

  const active = requested ?? (conversations && conversations.length ? conversations[0].id : NEW);

  // --- Loading -------------------------------------------------------------------------------------

  const notFound = useCallback(
    (error: unknown) => {
      if (error instanceof ApiError && error.status === 404) {
        navigate(HOME, { replace: true });
        return true;
      }
      return false;
    },
    [navigate],
  );

  useEffect(() => {
    getDocument(documentId)
      .then((loaded) => {
        setDocument(loaded);
        if (loaded.status === "ready" && loaded.needs_reembedding) {
          setNotice({ message: STALE_MESSAGE, libraryLink: true });
        }
        if (loaded.status !== "ready") {
          setPageError({ message: "This document isn't ready for questions yet. Check its status in the library.", libraryLink: true });
          return;
        }
        getSections(documentId)
          .then(setSections)
          .catch((error) => setSectionsError(messageOf(error)));
        listConversations(documentId)
          .then(setConversations)
          .catch((error) => !notFound(error) && setConversations([]));
      })
      .catch((error: unknown) => {
        if (notFound(error) || (error instanceof ApiError && error.status === 401)) return;
        setPageError({ message: messageOf(error), libraryLink: true });
      });
    getUsage()
      .then((loaded) => {
        setUsage(loaded);
        if (loaded.questions_used_today >= loaded.questions_per_day) setLimitReached(true);
      })
      .catch(() => setUsage(null));
  }, [documentId, notFound]);

  // The open conversation's messages
  useEffect(() => {
    if (conversations === null) return;
    // Just created by its first question, which is still on the sheet: nothing to load
    if (createdHere.current === active) return;
    setLocal([]);
    setNotice(null);
    setOpenMark(null);
    if (active === NEW) {
      setMessages([]);
      return;
    }
    const controller = new AbortController();
    setLoadingConversation(true);
    getConversation(active, controller.signal)
      .then((detail) => setMessages(detail.messages))
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && error.status === 404) {
          setParams({}, { replace: true }); // gone: open the newest instead
          return;
        }
        setNotice({ message: messageOf(error), libraryLink: false });
      })
      .finally(() => !controller.signal.aborted && setLoadingConversation(false));
    return () => controller.abort();
  }, [active, conversations === null]);

  // Leaving the page stops waiting for an answer (the server still finishes it)
  useEffect(() => () => askController.current?.abort(), []);

  function stopWaiting() {
    askController.current?.abort();
    askController.current = null;
    setAsking(false);
  }

  // --- Asking ---------------------------------------------------------------------------------------

  async function ask(text: string, replacing?: string) {
    const content = text.trim();
    if (!content || asking || limitReached) return;

    const key = `local-${++localKey.current}`;
    setNotice(null);
    setLocal((entries) => [
      ...entries.filter((entry) => entry.key !== replacing),
      { kind: "pending", key, question: content, label: waitLabel(content) },
    ]);
    setQuestion("");
    setAsking(true);
    const controller = new AbortController();
    askController.current = controller;

    try {
      let conversationId = active;
      if (conversationId === NEW) {
        const created = await startConversation(documentId);
        if (controller.signal.aborted) return;
        createdHere.current = created.id;
        conversationId = created.id;
        setConversations((list) => [created, ...(list ?? [])]);
        setParams({ c: created.id }, { replace: true });
      }
      const answer = await askQuestion(conversationId, content, controller.signal);
      if (controller.signal.aborted) return;
      const asked: Message = {
        id: `${answer.id}-question`,
        role: "user",
        content,
        outcome: null,
        citations: null,
        mode: null,
        retrieval_query: null,
        created_at: answer.created_at,
      };
      setMessages((list) => [...list, asked, answer]);
      setLocal((entries) => entries.filter((entry) => entry.key !== key));
      setAnnouncement(`Answer: ${spoken(answer)}`);
      getUsage()
        .then((loaded) => {
          setUsage(loaded);
          if (loaded.questions_used_today >= loaded.questions_per_day) setLimitReached(true);
        })
        .catch(() => undefined);
      listConversations(documentId).then(setConversations).catch(() => undefined);
    } catch (error) {
      if (controller.signal.aborted || (error instanceof ApiError && error.code === "aborted")) return;
      const drop = () => setLocal((entries) => entries.filter((entry) => entry.key !== key));
      if (error instanceof ApiError) {
        if (error.status === 503) {
          setLocal((entries) =>
            entries.map((entry) => (entry.key === key ? { kind: "failed", key, question: content, reason: "unavailable" } : entry)),
          );
          setAnnouncement("No answer came back this time. Your question wasn't counted.");
          return;
        }
        if (error.code === "network_error") {
          setLocal((entries) =>
            entries.map((entry) => (entry.key === key ? { kind: "failed", key, question: content, reason: "network" } : entry)),
          );
          return;
        }
        if (error.status === 401) return;
        drop();
        setQuestion(content); // kept, so nothing is lost
        if (error.code === "daily_limit_reached") {
          setLimitReached(true);
          getUsage().then(setUsage).catch(() => undefined); // the count the limit was reached at
          return;
        }
        if (error.code === "embedded_with_fake_ai") {
          setNotice({
            message: "This document was prepared with the local test AI, so the real AI can't answer from it yet. Retry it from the library to prepare it again.",
            libraryLink: true,
          });
          return;
        }
        if (error.code === "embedding_model_changed") {
          setNotice({ message: STALE_MESSAGE, libraryLink: true });
          return;
        }
        if (error.code === "document_not_ready") {
          setNotice({ message: "This document isn't ready for questions any more. Check its status in the library.", libraryLink: true });
          return;
        }
        if (notFound(error)) return;
        setNotice({ message: error.message, libraryLink: false });
        return;
      }
      drop();
      setQuestion(content);
      setNotice({ message: messageOf(error), libraryLink: false });
    } finally {
      if (askController.current === controller) {
        askController.current = null;
        setAsking(false);
      }
    }
  }

  function openConversation(id: string | typeof NEW) {
    if (id === active) return;
    stopWaiting();
    createdHere.current = null;
    setParams({ c: id });
    setRailOpen(false);
  }

  function fill(text: string) {
    setQuestion(text);
    setTab("answers");
    setFocusComposer((n) => n + 1); // after the Answers tab is showing
  }

  useEffect(() => {
    if (focusComposer) composer.current?.focus();
  }, [focusComposer]);

  /** A margin mark: open its first page in the viewer and mark the passage. */
  function openPage(key: string, citation: Citation) {
    setOpenMark({ key, citation });
    setTarget({ page: citation.page_start, snippet: citation.snippet, id: ++targetId.current });
    setPdfWanted(true);
    if (!wide) {
      setTab("page");
      return;
    }
    // On a medium screen the viewer sits below the sheet: bring it into view
    const box = viewer.current?.getBoundingClientRect();
    if (box && (box.top > window.innerHeight || box.bottom < 0)) {
      viewer.current?.scrollIntoView?.({ block: "start", behavior: "smooth" });
    }
  }

  function onTabKey(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    const next = event.key === "Home" ? "answers" : event.key === "End" ? "page" : tab === "answers" ? "page" : "answers";
    setTab(next);
    if (next === "page") setPdfWanted(true);
    window.document.getElementById(`tab-${next}`)?.focus();
  }

  // --- The page -------------------------------------------------------------------------------------

  const entries = [...entriesFrom(messages), ...local];
  const canAsk = !asking && !limitReached && document?.status === "ready";
  const isNew = active === NEW && entries.length === 0;

  return (
    <div className="min-h-dvh bg-desk">
      <TopBar title={document?.title}>
        {document && (
          <button
            type="button"
            aria-expanded={railOpen}
            aria-controls="rail"
            onClick={() => setRailOpen((open) => !open)}
            className="h-11 rounded-sheet px-3 text-body font-medium text-cover-ink underline decoration-cover-muted underline-offset-[3px] md:hidden"
          >
            Sections
          </button>
        )}
      </TopBar>

      <p aria-live="polite" className="sr-only">
        {announcement}
      </p>

      {!wide && !pageError && document && (
        <div role="tablist" aria-label="Answers or page" className="flex border-b border-rule bg-sheet">
          {(["answers", "page"] as const).map((name) => (
            <button
              key={name}
              id={`tab-${name}`}
              type="button"
              role="tab"
              aria-selected={tab === name}
              aria-controls={`panel-${name}`}
              tabIndex={tab === name ? 0 : -1}
              onKeyDown={onTabKey}
              onClick={() => {
                setTab(name);
                if (name === "page") setPdfWanted(true);
              }}
              className={`h-11 flex-1 border-b-2 text-body font-medium ${
                tab === name ? "border-ballpoint text-ballpoint" : "border-transparent text-ink-muted hover:text-ink"
              }`}
            >
              {name === "answers" ? "Answers" : viewerPage && pdfWanted ? `Page ${viewerPage}` : "Page"}
            </button>
          ))}
        </div>
      )}

      {pageError && (
        <main className="mx-auto flex max-w-[45rem] flex-col items-start gap-3 px-4 py-10">
          <p className="flex items-start gap-2 text-body text-ink">
            <span className="text-examiner">
              <AlertIcon />
            </span>
            {pageError.message}
          </p>
          <Link to={HOME} className="inline-flex h-11 items-center text-body font-medium text-ballpoint underline">
            Back to the library
          </Link>
        </main>
      )}

      {!pageError && !document && (
        <p className="px-5 py-10 text-body text-ink-muted" role="status">
          Opening the document…
        </p>
      )}

      {!pageError && document && (
        <div className="flex flex-wrap items-start gap-5 px-4 py-5 md:px-5">
          <SectionRail
            id="rail"
            document={document}
            sections={sections}
            sectionsError={sectionsError}
            conversations={conversations ?? []}
            activeConversation={active}
            canAsk={canAsk}
            onSummarise={(section) => {
              setRailOpen(false);
              ask(summariseRequest(section));
            }}
            onNewConversation={() => openConversation(NEW)}
            onOpenConversation={openConversation}
            // Sticky only once the rail, sheet and viewer fit side by side; below that the viewer wraps under them
            className={`w-full rounded-sheet bg-sheet p-5 shadow-panel md:flex md:w-[264px] md:shrink-0 min-[1340px]:sticky min-[1340px]:top-5 min-[1340px]:max-h-[calc(100dvh-6rem)] min-[1340px]:overflow-y-auto ${
              railOpen ? "flex" : "hidden"
            }`}
          />

          <main
            aria-label="Answer sheet"
            className={`min-w-0 flex-[999_1_560px] rounded-sheet bg-sheet py-2 pr-4 shadow-sheet md:pr-8 ${
              !wide && tab !== "answers" ? "hidden" : ""
            }`}
          >
            <div {...(wide ? {} : { id: "panel-answers", role: "tabpanel", "aria-labelledby": "tab-answers" })}>
            {loadingConversation && entries.length === 0 && (
              <p role="status" className="py-8 pl-[70px] text-body text-ink-muted md:pl-[112px]">
                Opening the conversation…
              </p>
            )}

            {isNew && !loadingConversation && (
              <div className={`grid grid-cols-[56px_minmax(0,1fr)] gap-x-[14px] md:grid-cols-[88px_minmax(0,1fr)] md:gap-x-6 ${RULED}`}>
                <div />
                <div className="flex flex-col gap-2 py-6">
                  <h1 className="text-document-title text-ink">Ask {document.title} a question</h1>
                  <p className="max-w-answer text-body text-ink-muted">
                    Every answer is marked in the margin with the page and section it came from.
                  </p>
                  {sections && suggestions(sections).length > 0 && (
                    <div className="mt-3 flex flex-col items-start">
                      <h2 className="text-small font-medium text-ink-muted">You could ask</h2>
                      <ul className="flex flex-col items-start">
                        {suggestions(sections).map((suggestion) => (
                          <li key={suggestion}>
                            <button
                              type="button"
                              onClick={() => fill(suggestion)}
                              className="inline-flex min-h-11 items-center text-left text-question-phone text-ballpoint underline decoration-ballpoint/40 underline-offset-[3px] hover:decoration-ballpoint md:text-question"
                            >
                              {suggestion}
                            </button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              </div>
            )}

            <AnswerSheet
              entries={entries}
              openMark={openMark?.key ?? null}
              onOpenMark={openPage}
              onAskAgain={(text, key) => ask(text, key)}
              asking={asking}
            />

            {notice && (
              <div className="mb-4 ml-[70px] flex max-w-answer flex-col items-start gap-1 rounded-sheet bg-examiner-tint px-4 py-3 md:ml-[112px]" role="alert">
                <p className="flex items-start gap-2 text-body text-ink">
                  <span className="text-examiner">
                    <AlertIcon />
                  </span>
                  <span>{notice.message}</span>
                </p>
                {notice.libraryLink && (
                  <Link to={HOME} className="inline-flex h-11 items-center pl-6 text-body font-medium text-ballpoint underline">
                    Go to the library
                  </Link>
                )}
              </div>
            )}

            <div className="pb-4">
              <Composer
                ref={composer}
                value={question}
                onChange={setQuestion}
                onAsk={() => ask(question)}
                asking={asking}
                limitNote={limitReached ? limitNoteFor(usage) : null}
                usage={usage}
              />
            </div>
            </div>
          </main>

          {document.status === "ready" && (
            <div
              ref={viewer}
              className={`min-w-0 flex-[1_1_420px] md:max-w-[520px] min-[1340px]:sticky min-[1340px]:top-5 ${
                !wide && tab !== "page" ? "hidden" : ""
              }`}
            >
              <PdfViewer
                documentId={documentId}
                pageCount={document.page_count ?? 1}
                load={wide || pdfWanted}
                target={target}
                onPageChange={setViewerPage}
                onAskAboutPage={(page) => fill(`What does page ${page} say?`)}
                panelProps={wide ? undefined : { id: "panel-page", role: "tabpanel", "aria-labelledby": "tab-page" }}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
