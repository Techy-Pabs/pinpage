"""Answering in each mode: whole pages, a section summary, the stored
overview, an ordinary question (retrieval), or a worked-out answer to a
question about the asker's own situation. Each returns an Answer; the route
saves it. A question that would be not found gets one second chance: it is
restated, routed and searched again.

Every database read here goes through the membership query, and the read
transaction is ended before any AI request.
"""

import logging
import uuid
from dataclasses import dataclass, field

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models import Document, DocumentChunk, DocumentOverview, DocumentPage, DocumentSection, WorkspaceMember
from app.models.conversation import OUTCOME_ANSWERED, OUTCOME_NOT_FOUND
from app.models.overview import OVERVIEW_READY
from app.services.ai import FAKE_EMBEDDING_ID, AIClient, AIServiceError, ChatMessage, answer_deadline, time_left
from app.services.citations import cite, trim_at_last_marker, trim_to_cited_lines
from app.services.prompts import (
    NOT_FOUND_MESSAGE,
    build_combine_prompt,
    build_grounding_prompt,
    build_page_prompt,
    build_summary_prompt,
    build_worked_prompt,
)
from app.services.prompts import marker as marker_for
from app.services.followups import needs_rewrite, restate_question, rewrite_follow_up, same_question
from app.services.leak_check import PROMPT_LEAK_MESSAGE, repeats_prompt
from app.services.requests import (
    MODE_OVERVIEW,
    MODE_PAGE,
    MODE_QUESTION,
    MODE_SECTION,
    MODE_WORKED,
    ParsedRequest,
    SectionInfo,
    parse_request,
)
from app.services.processing import MIN_CHARS_PER_PAGE, is_stale
from app.services.worked import check_worked_out, situation_question
from app.services.retrieval import RetrievedChunk, above_cutoff, scored_chunks
from app.services.sections import KIND_BODY

logger = logging.getLogger(__name__)


class EmbeddingMismatch(Exception):
    """The document's vectors came from another embedding model, or from the
    local fake AI (fake=True): searching them with this AI's query vectors
    would return meaningless excerpts. Raised before any AI request; the
    document must be retried, which embeds it again."""

    def __init__(self, document_id: str, embedded_by: str):
        super().__init__(document_id)
        self.embedded_by = embedded_by
        self.fake = embedded_by == FAKE_EMBEDDING_ID


@dataclass
class Answer:
    content: str
    outcome: str
    mode: str
    citations: list[dict] = field(default_factory=list)
    retrieval_query: str | None = None
    # The excerpts retrieval kept (ordinary questions only); never saved,
    # but the quality check scores them
    retrieved: list[RetrievedChunk] = field(default_factory=list)
    # Not found answers to ordinary questions: the closest sections
    # [{"number", "title", "page"}], from the retrieval scores
    closest_sections: list[dict] | None = None
    # Answered from the stored overview with no AI request at all: not
    # counted toward the daily limit. An overview reached through a rewrite
    # or a second chance used AI requests, so it counts
    free: bool = False
    # Restated and searched again after a first try came back not found
    second_chance: bool = False


def cited_or_not_found(reply: str, excerpts: list[RetrievedChunk], mode: str) -> Answer:
    """Only valid markers become citations; none means the not found answer."""
    cited = cite(reply, excerpts)
    if cited.citations:
        return Answer(cited.text, OUTCOME_ANSWERED, mode, cited.citations)
    return Answer(NOT_FOUND_MESSAGE, OUTCOME_NOT_FOUND, mode)


def complete_reply(
    ai: AIClient, system_prompt: str, messages: list[ChatMessage], max_tokens: int, excerpt_count: int, kind: str,
    *, part: bool = False, reasoning_effort: str | None = None,
) -> str:
    """The reply's text, never cut off mid sentence. An answer cut off at
    max_tokens is trimmed to its last valid marker; one with nothing left is
    an AIServiceError (503, nothing saved or counted), since "not found"
    would be a false statement about the document. A part summary is
    trimmed to its last cited line instead, and may come back empty."""
    reply = ai.generate(system_prompt, messages, max_tokens, reasoning_effort)
    if not reply.truncated:
        return reply.text
    trimmed = (trim_to_cited_lines if part else trim_at_last_marker)(reply.text, excerpt_count)
    # Lengths only, never the text
    logger.warning(
        "%s reply cut off at max_tokens=%d: kept %d of %d characters",
        kind, max_tokens, len(trimmed), len(reply.text),
    )
    if not trimmed and not part:
        raise AIServiceError("reply cut off with nothing cited", retryable=False)
    return trimmed


def visible_document_query(user_id: uuid.UUID, document_id: uuid.UUID):
    """The membership condition every query in this module joins on."""
    return (
        select(Document.id)
        .join(WorkspaceMember, WorkspaceMember.workspace_id == Document.workspace_id)
        .where(Document.id == document_id, WorkspaceMember.user_id == user_id)
    )


def section_infos(db: Session, user_id: uuid.UUID, document_id: uuid.UUID) -> list[SectionInfo]:
    """The document's sections, in order, for the request parser."""
    rows = db.execute(
        select(
            DocumentSection.position, DocumentSection.number, DocumentSection.title,
            DocumentSection.level, DocumentSection.kind,
        )
        .where(DocumentSection.document_id.in_(visible_document_query(user_id, document_id)))
        .order_by(DocumentSection.position)
    ).all()
    return [SectionInfo(*row) for row in rows]


# --- Pages ---------------------------------------------------------------------------------

def _join_pages(pages: list[int]) -> str:
    """"pages 10 to 12" for a run, "pages 3, 7 and 9" otherwise, "page 4" for one."""
    if len(pages) == 1:
        return f"page {pages[0]}"
    if pages == list(range(pages[0], pages[-1] + 1)):
        return f"pages {pages[0]} to {pages[-1]}"
    return "pages " + ", ".join(map(str, pages[:-1])) + f" and {pages[-1]}"


def _page_sections(
    db: Session, user_id: uuid.UUID, document_id: uuid.UUID, pages: list[int]
) -> dict[int, tuple[str | None, str]]:
    """For each page, the section that covers most of it: the one whose
    chunks on that page hold the most text. Front matter counts here."""
    rows = db.execute(
        select(
            DocumentChunk.page_start, DocumentChunk.page_end, func.length(DocumentChunk.content),
            DocumentSection.position, DocumentSection.number, DocumentSection.title,
        )
        .join(DocumentSection, DocumentSection.id == DocumentChunk.section_id)
        .where(
            DocumentChunk.document_id.in_(visible_document_query(user_id, document_id)),
            DocumentChunk.page_start <= max(pages),
            DocumentChunk.page_end >= min(pages),
        )
    ).all()
    best: dict[int, tuple[str | None, str]] = {}
    for page in pages:
        weights: dict[tuple[int, str | None, str], int] = {}
        for page_start, page_end, length, position, number, title in rows:
            if page_start <= page <= page_end:
                key = (position, number, title)
                weights[key] = weights.get(key, 0) + length
        if weights:
            (_, number, title), _ = max(weights.items(), key=lambda item: (item[1], -item[0][0]))
            best[page] = (number, title)
    return best


def answer_pages(
    db: Session, ai: AIClient, user_id: uuid.UUID, document: Document, request: ParsedRequest,
    history: list[ChatMessage], question: str,
) -> Answer:
    page_count = document.page_count
    if request.out_of_range:
        return Answer(
            f"This document has {page_count} pages. Ask about a page between 1 and {page_count}.",
            OUTCOME_NOT_FOUND, MODE_PAGE,
        )

    limit = settings.max_pages_per_question
    pages = request.pages[:limit]
    texts = dict(db.execute(
        select(DocumentPage.page_number, DocumentPage.text)
        .where(
            DocumentPage.document_id.in_(visible_document_query(user_id, document.id)),
            DocumentPage.page_number.in_(pages),
        )
    ).all())
    sections = _page_sections(db, user_id, document.id, pages)
    db.commit()  # no transaction stays open while the AI works

    # Fewer than 20 characters is "no readable text", as for scans
    unreadable = [p for p in pages if len(texts.get(p, "").strip()) < MIN_CHARS_PER_PAGE]
    readable = [p for p in pages if p not in unreadable]
    notes = []
    if unreadable and readable:
        notes.append(f"{_join_pages(unreadable).capitalize()} {'has' if len(unreadable) == 1 else 'have'} no readable text.")
    if len(request.pages) > limit:
        notes.append(f"I looked at {_join_pages(pages)} only. Ask about later pages separately.")

    if not readable:
        # No AI request for pages with nothing to read
        verb = "has" if len(unreadable) == 1 else "have"
        answer = Answer(f"{_join_pages(unreadable).capitalize()} {verb} no readable text.", OUTCOME_NOT_FOUND, MODE_PAGE)
    else:
        excerpts = [
            RetrievedChunk(
                chunk_id=uuid.uuid4(), content=texts[p], page_start=p, page_end=p,
                section_number=sections.get(p, (None, document.title))[0],
                section_title=sections.get(p, (None, document.title))[1],
                similarity=1.0,
            )
            for p in readable
        ]
        reply = complete_reply(
            ai, build_page_prompt(document.title, excerpts), [*history, {"role": "user", "content": question}],
            settings.ai_max_tokens_page, len(excerpts), "Page",
        )
        answer = cited_or_not_found(reply, excerpts, MODE_PAGE)

    if notes:
        answer.content = answer.content + "\n\n" + " ".join(notes)
    return answer


# --- Sections --------------------------------------------------------------------------------

def _section_name(section: SectionInfo) -> str:
    """How messages name a section: "section 4", "Part II", or its title."""
    if section.number:
        return section.number if not section.number[0].isdigit() else f"section {section.number}"
    return f'"{section.title}"'


def _without_overlap(previous: str, current: str, longest: int) -> str:
    """current without the text it repeats from the end of previous (the
    splitter's overlap), so the model doesn't read it twice."""
    for size in range(min(len(previous), len(current), longest), 9, -1):
        if previous.endswith(current[:size]):
            return current[size:].lstrip()
    return current


def section_excerpts(
    db: Session, user_id: uuid.UUID, document_id: uuid.UUID, section: SectionInfo, all_sections: list[SectionInfo]
) -> tuple[list[RetrievedChunk], list[SectionInfo]]:
    """The section's chunks with its subsections', in document order, front
    matter excluded and overlaps removed; and its direct subsections."""
    family = [section]
    for later in all_sections:
        if later.position <= section.position:
            continue
        if later.level <= section.level:
            break
        family.append(later)
    positions = [s.position for s in family if s.kind == KIND_BODY]
    children = [s for s in family[1:] if s.level == section.level + 1]

    rows = db.execute(
        select(
            DocumentChunk.id, DocumentChunk.content, DocumentChunk.page_start, DocumentChunk.page_end,
            DocumentSection.number, DocumentSection.title, DocumentSection.id,
        )
        .join(DocumentSection, DocumentSection.id == DocumentChunk.section_id)
        .where(
            DocumentChunk.document_id.in_(visible_document_query(user_id, document_id)),
            DocumentSection.position.in_(positions),
            DocumentSection.kind == KIND_BODY,
        )
        .order_by(DocumentChunk.position)
    ).all()

    excerpts: list[RetrievedChunk] = []
    previous_text, previous_section = "", None
    for chunk_id, content, page_start, page_end, number, title, section_id in rows:
        # The splitter only overlaps chunks within one section
        text = _without_overlap(previous_text, content, 2 * settings.chunk_overlap) if section_id == previous_section else content
        if text.strip():
            excerpts.append(RetrievedChunk(chunk_id, text, page_start, page_end, number, title, 1.0))
        previous_text, previous_section = content, section_id
    return excerpts, children


def _parts(excerpts: list[RetrievedChunk], part_chars: int) -> list[list[int]]:
    """Excerpt indexes grouped into parts of at most part_chars characters."""
    parts: list[list[int]] = [[]]
    size = 0
    for index, excerpt in enumerate(excerpts):
        if parts[-1] and size + len(excerpt.content) > part_chars:
            parts.append([])
            size = 0
        parts[-1].append(index)
        size += len(excerpt.content)
    return parts


def answer_section(
    db: Session, ai: AIClient, user_id: uuid.UUID, document: Document, request: ParsedRequest,
    all_sections: list[SectionInfo], history: list[ChatMessage], question: str,
) -> Answer:
    if request.section is None:
        return Answer(
            f"I couldn't find {request.unknown_section} in this document. The sections are listed under Sections.",
            OUTCOME_NOT_FOUND, MODE_SECTION,
        )
    section = request.section
    excerpts, children = section_excerpts(db, user_id, document.id, section, all_sections)
    db.commit()  # no transaction stays open while the AI works
    if not excerpts:
        return Answer(NOT_FOUND_MESSAGE, OUTCOME_NOT_FOUND, MODE_SECTION)

    parts = _parts(excerpts, settings.summary_part_chars)
    if len(parts) > settings.summary_max_parts:
        # No AI request: point to smaller pieces instead
        name = _section_name(section)
        if children:
            pieces = ", ".join(c.number or c.title for c in children)
            hint = f"Ask about one of its subsections: {pieces}."
        else:
            first, last = excerpts[0].page_start, excerpts[-1].page_end
            hint = f"Ask about its pages instead, up to {settings.max_pages_per_question} at a time (it covers pages {first} to {last})."
        return Answer(
            f"{name[0].upper()}{name[1:]} is too long to summarise in one go. {hint}", OUTCOME_NOT_FOUND, MODE_SECTION
        )

    request_messages = [*history, {"role": "user", "content": question}]
    limit = settings.ai_max_tokens_summary
    if len(parts) == 1:
        reply = complete_reply(
            ai, build_summary_prompt(document.title, list(enumerate(excerpts))), request_messages,
            limit, len(excerpts), "Summary",
        )
    else:
        # One request per part, each keeping the markers of the whole section,
        # then one request that combines the part summaries
        summaries = [
            complete_reply(
                ai,
                build_summary_prompt(
                    document.title, [(i, excerpts[i]) for i in part], part=number, parts=len(parts)
                ),
                [{"role": "user", "content": question}],
                limit, len(excerpts), "Summary part", part=True,
            )
            for number, part in enumerate(parts, start=1)
        ]
        # A part cut off with nothing left adds nothing to combine
        summaries = [summary for summary in summaries if summary]
        if not summaries:
            raise AIServiceError("every summary part was cut off with nothing cited", retryable=False)
        reply = complete_reply(
            ai, build_combine_prompt(document.title, summaries), request_messages, limit, len(excerpts), "Summary",
        )
    logger.info("Section summary for document %s: %d excerpts in %d part(s)", document.id, len(excerpts), len(parts))
    return cited_or_not_found(reply, excerpts, MODE_SECTION)


# --- Questions about the whole document --------------------------------------------------------

def ready_overview(db: Session, document: Document) -> DocumentOverview | None:
    overview = db.get(DocumentOverview, document.id)
    return overview if overview is not None and overview.status == OVERVIEW_READY and overview.points else None


def answer_overview(db: Session, document: Document, request: ParsedRequest) -> Answer | None:
    """The answer from the stored overview, with no AI request: the first
    count main points (all of them if no number was asked for), then a line
    per section for a summary. Each line keeps the citations it was stored
    with, numbered again for this answer. None if there is no ready overview."""
    overview = ready_overview(db, document)
    if overview is None:
        return None
    points = overview.points[: request.count] if request.count else overview.points
    lines = [(point["text"], point["citations"]) for point in points]
    if request.with_sections:
        for section in overview.sections:
            name = f"{section['number']} {section['title']}" if section.get("number") else section["title"]
            lines.append((f"{name}: {section['text']}", section["citations"]))

    citations: list[dict] = []
    markers: dict[tuple, str] = {}
    content = []
    for text, cited in lines:
        own = []
        for citation in cited:
            key = (citation["page_start"], citation["page_end"], citation["section_number"], citation["snippet"])
            if key not in markers:
                markers[key] = f"S{len(markers) + 1}"
                citations.append({**citation, "marker": markers[key]})
            if markers[key] not in own:
                own.append(markers[key])
        content.append(text + " " + "".join(f"[{m}]" for m in own))
    return Answer("\n".join(content), OUTCOME_ANSWERED, MODE_OVERVIEW, citations)


def answers_from_overview(db: Session, user_id: uuid.UUID, document: Document, question: str) -> bool:
    """True if this question would be answered from the stored overview (no
    AI request, not counted toward the daily limit)."""
    sections = section_infos(db, user_id, document.id)
    request = parse_request(question, document.page_count or 0, sections, document.title)
    return request.mode == MODE_OVERVIEW and ready_overview(db, document) is not None


# --- Ordinary questions -----------------------------------------------------------------------

def closest_sections(chunks: list[RetrievedChunk], floor: float, limit: int = 3) -> list[dict]:
    """The sections of the closest chunks, best first, each once, scoring at
    least floor: where a not found answer points the reader. No AI request."""
    sections: list[dict] = []
    seen = set()
    for chunk in sorted(chunks, key=lambda c: -c.similarity):
        key = (chunk.section_number, chunk.section_title)
        if chunk.similarity < floor or key in seen:
            continue
        seen.add(key)
        sections.append({"number": chunk.section_number, "title": chunk.section_title, "page": chunk.page_start})
        if len(sections) == limit:
            break
    return sections


def answer_question(
    db: Session, ai: AIClient, user_id: uuid.UUID, document: Document, history: list[ChatMessage],
    question: str, retrieval_text: str, *, worked: bool = False, asked: str | None = None,
) -> Answer:
    """Retrieval with retrieval_text (the question, its rewrite or its
    restatement); the answer prompt gets question, the user's own words.
    worked: the question describes the asker's situation, so the answer may
    apply the rules step by step (see app/services/worked.py). asked: the
    user's question as they wrote it, when question has more after it."""
    [vector] = ai.embed_batch([retrieval_text], "query")
    scored = scored_chunks(db, user_id, document.id, vector, top_k=settings.retrieval_top_k)
    chunks = above_cutoff(scored, settings.retrieval_min_similarity, document.id)
    db.commit()
    if not chunks:
        # Nothing close enough: no chat request at all, but say where to look
        return Answer(
            NOT_FOUND_MESSAGE, OUTCOME_NOT_FOUND, MODE_QUESTION,
            closest_sections=closest_sections(scored, settings.closest_section_floor),
        )
    prompt = (build_worked_prompt if worked else build_grounding_prompt)(document.title, chunks)
    max_tokens = settings.ai_max_tokens_worked if worked else settings.ai_max_tokens_question
    reply = complete_reply(
        ai, prompt, [*history, {"role": "user", "content": question}], max_tokens, len(chunks),
        "Worked-out" if worked else "Question",
        reasoning_effort=settings.ai_reasoning_effort_worked if worked else None,
    )
    if worked:
        # The facts a worked-out answer takes from the question must be the user's own:
        # this question and their earlier ones in the conversation
        earlier = [message["content"] for message in history if message["role"] == "user"]
        answer = _worked_or_cited(reply, chunks, "\n".join([*earlier, asked or question]))
    else:
        answer = cited_or_not_found(reply, chunks, MODE_QUESTION)
    answer.retrieved = chunks
    if answer.outcome == OUTCOME_NOT_FOUND:
        # The model found nothing in them: these were still the closest sections
        answer.closest_sections = closest_sections(chunks, settings.closest_section_floor)
    return answer


def _worked_or_cited(reply: str, chunks: list[RetrievedChunk], asked: str) -> Answer:
    """A worked-out reply after its checks: mode worked if it used the
    worked-out lines, question if it answered as usual."""
    cited = cite(reply, chunks)
    sources = {marker_for(index): chunk.content for index, chunk in enumerate(chunks)}
    checked = check_worked_out(cited.text, cited.citations, asked, sources)
    used = {citation["marker"] for citation in cited.citations if f"[{citation['marker']}]" in checked.text}
    citations = [citation for citation in cited.citations if citation["marker"] in used]
    if not citations:
        return Answer(NOT_FOUND_MESSAGE, OUTCOME_NOT_FOUND, MODE_QUESTION)
    return Answer(checked.text, OUTCOME_ANSWERED, MODE_WORKED if checked.worked else MODE_QUESTION, citations)


# --- Any question ---------------------------------------------------------------------------------

def answer_message(
    db: Session, ai: AIClient, user_id: uuid.UUID, document: Document, history: list[ChatMessage],
    question: str, follow_up: bool,
) -> Answer:
    """The answer to one question about a ready document, in whichever mode
    it asks for. follow_up: the conversation already has an answered
    question. Raises AIServiceError if the AI can't answer, and
    EmbeddingMismatch, before any AI request, if the document was embedded
    by the fake AI and ai is a real one (every caller is refused).

    Used by the ask route and by the quality check, which calls it directly
    so that quality runs never count toward a user's daily limit. Nothing is
    saved here.

    The whole answer (rewrite, embedding, every attempt and every summary
    part) shares one deadline, ANSWER_TIME_LIMIT_SECONDS: past it, the
    next AI request raises AnswerTimeUp, an AIServiceError (503). An
    answer that repeats the prompt's rules is replaced (see leak_check)."""
    if is_stale(document, ai):
        raise EmbeddingMismatch(str(document.id), document.embedding_model or "")
    with answer_deadline(settings.answer_time_limit_seconds):
        answer = _answer_message(db, ai, user_id, document, history, question, follow_up)
    if repeats_prompt(answer.content):
        # An answer that repeats the prompt's rules is never shown. Ids only, never the text
        logger.warning("Answer for document %s replaced: it repeated the prompt's rules (%s mode)", document.id, answer.mode)
        return Answer(PROMPT_LEAK_MESSAGE, OUTCOME_NOT_FOUND, answer.mode, retrieval_query=answer.retrieval_query)
    return answer


def _answer_message(
    db: Session, ai: AIClient, user_id: uuid.UUID, document: Document, history: list[ChatMessage],
    question: str, follow_up: bool,
) -> Answer:
    sections = section_infos(db, user_id, document.id)
    db.commit()  # no transaction stays open while the AI works
    page_count = document.page_count or 0

    # What the question asks for: no AI request
    request = parse_request(question, page_count, sections, document.title)
    if request.mode == MODE_OVERVIEW:
        # From the stored overview, with no AI request: free. Until it is
        # written (or if it is unavailable), the question is answered by retrieval
        answer = answer_overview(db, document, request)
        if answer is not None:
            answer.free = True
            return answer
        request = ParsedRequest(mode=MODE_QUESTION)

    # A follow up ("and for part time staff?") is rewritten into a standalone
    # question, for routing and retrieval. Any failure keeps the original; never a 503.
    retrieval_query = None
    if request.mode == MODE_QUESTION and settings.rewrite_follow_ups and needs_rewrite(question, follow_up):
        rewritten = rewrite_follow_up(ai, history, question)
        if rewritten and rewritten != question:
            if repeats_prompt(rewritten):
                logger.warning("Follow up rewrite for document %s discarded: it repeated a prompt", document.id)
            else:
                retrieval_query = rewritten
                # Routed again: the rewrite may name a page or section, or ask about the whole document
                request = parse_request(rewritten, page_count, sections, document.title)

    worked = situation_question(question)
    answer = _answer_request(
        db, ai, user_id, document, history, sections, request, question, retrieval_query or question, worked
    )
    answer.retrieval_query = retrieval_query  # kept on the answer, for seeing why it was found or missed

    if _wants_second_chance(answer):
        second = _second_chance(
            db, ai, user_id, document, history, sections, question, retrieval_query or question, worked, answer
        )
        if second is not None:
            return second
    return answer


def _answer_request(
    db: Session, ai: AIClient, user_id: uuid.UUID, document: Document, history: list[ChatMessage],
    sections: list[SectionInfo], request: ParsedRequest, question: str, retrieval_text: str, worked: bool,
    asked: str | None = None,
) -> Answer:
    """The answer in the request's mode. question is what the answer prompt
    gets; retrieval_text is what is searched for; asked is the user's own
    question, when question has a restatement after it."""
    if request.mode == MODE_OVERVIEW:
        # Reached through a rewrite or a restatement: AI requests were used, so not free
        answer = answer_overview(db, document, request)
        if answer is not None:
            return answer
        request = ParsedRequest(mode=MODE_QUESTION)
    if request.mode == MODE_PAGE:
        return answer_pages(db, ai, user_id, document, request, history, question)
    if request.mode == MODE_SECTION:
        return answer_section(db, ai, user_id, document, request, sections, history, question)
    # Embed, retrieve from this document only, answer with citations
    return answer_question(db, ai, user_id, document, history, question, retrieval_text, worked=worked, asked=asked)


def _wants_second_chance(answer: Answer) -> bool:
    """A question that came back not found, with time left for one more try."""
    if not settings.second_chance or answer.outcome != OUTCOME_NOT_FOUND:
        return False
    if answer.mode not in (MODE_QUESTION, MODE_WORKED) or answer.content != NOT_FOUND_MESSAGE:
        return False
    left = time_left()
    if left is not None and left < settings.second_chance_min_seconds:
        logger.info("No second chance: %.0f seconds of the answer's time left", left)
        return False
    return True


def _second_chance(
    db: Session, ai: AIClient, user_id: uuid.UUID, document: Document, history: list[ChatMessage],
    sections: list[SectionInfo], question: str, searched: str, worked: bool, first: Answer,
) -> Answer | None:
    """One more try: the searched text restated (spelling corrected, asked
    plainly), routed and searched again. None keeps the first answer: the
    restatement failed, changed nothing, repeated a prompt, or the AI
    failed during the second try (never a 503 because of a second chance).
    The answer prompt gets the user's question with the restatement after it."""
    restated = restate_question(ai, searched)
    if restated is None or same_question(restated, searched) or same_question(restated, question):
        return None
    if repeats_prompt(restated):
        logger.warning("Restated question for document %s discarded: it repeated a prompt", document.id)
        return None
    request = parse_request(restated, document.page_count or 0, sections, document.title)
    try:
        answer = _answer_request(
            db, ai, user_id, document, history, sections, request,
            f"{question}\n\nIn other words: {restated}", restated, worked, asked=question,
        )
    except AIServiceError:
        db.rollback()
        logger.info("Second chance for document %s stopped: the AI didn't answer in time", document.id)
        return None
    answer.retrieval_query = restated
    answer.second_chance = True
    if answer.outcome == OUTCOME_NOT_FOUND and not answer.closest_sections:
        answer.closest_sections = first.closest_sections
    return answer
