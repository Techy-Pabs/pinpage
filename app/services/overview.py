"""The document overview: written once after a document is ready, then used
to answer questions about the whole document without searching it.

One chat request reads the whole document (above OVERVIEW_MAX_CHARS, one
request per part and one to combine the parts' points) and replies with
lines: 4 to 6 POINT lines, a SECTION line per top-level section, and 8 to
10 QUESTION lines. The server keeps only what it can check:

- POINT and SECTION lines go through cite(), like an answer: unknown
  markers are removed, and a line left with no valid marker is dropped.
  Lines that repeat the prompt's rules are dropped too. Fewer than
  MIN_POINTS points make the overview unavailable (nothing_cited).
- QUESTION lines must look like a question (ending "?", at most
  MAX_QUESTION_CHARS, no link). They are embedded in one batch request, and
  only those whose closest chunk scores at least RETRIEVAL_MIN_SIMILARITY
  are kept, at most MAX_QUESTIONS.

A failure never touches the document: it is ready already. The overview is
marked unavailable, and POST /documents/{id}/overview/retry writes it again
(the document's embeddings are only read, never redone).
"""

import logging
import re
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field

from sqlalchemy import func, select, update
from sqlalchemy.orm import Session, sessionmaker

from app.core.config import settings
from app.models import Document, DocumentChunk, DocumentOverview, DocumentSection
from app.models.document import STATUS_READY
from app.models.overview import OVERVIEW_READY, OVERVIEW_UNAVAILABLE, OVERVIEW_WRITING
from app.services.ai import AIClient, AIServiceError, longer_timeout
from app.services.citations import cite
from app.services.leak_check import repeats_prompt
from app.services.prompts import build_overview_combine_prompt, build_overview_prompt
from app.services.retrieval import RetrievedChunk
from app.services.sections import KIND_BODY

logger = logging.getLogger(__name__)

MIN_POINTS = 2
MAX_POINTS = 6
MAX_QUESTIONS = 10
MAX_QUESTION_CHARS = 200

_POINT = re.compile(r"^\s*POINT\s*:\s*(.+)$", re.IGNORECASE)
_SECTION = re.compile(r"^\s*SECTION\s+(\d{1,3})\s*:\s*(.+)$", re.IGNORECASE)
_QUESTION = re.compile(r"^\s*QUESTION\s*:\s*(.+)$", re.IGNORECASE)
_LINK = re.compile(r"https?://|www\.", re.IGNORECASE)
_MARKERS = re.compile(r"\s*\[\s*S\d+(?:\s*[,;]\s*S\d+)*\s*\]", re.IGNORECASE)


@dataclass
class TopSection:
    number: str | None
    title: str
    start_page: int

    @property
    def label(self) -> str:
        name = f"{self.number} {self.title}" if self.number and self.number != self.title else self.title
        return f"{name} (from page {self.start_page})"


@dataclass
class OverviewDraft:
    """What the reply holds once checked, before the questions are."""

    points: list[dict] = field(default_factory=list)
    sections: list[dict] = field(default_factory=list)
    questions: list[str] = field(default_factory=list)


# --- What the model reads --------------------------------------------------------------------

def _without_overlap(previous: str, current: str, longest: int) -> str:
    for size in range(min(longest, len(previous), len(current)), 0, -1):
        if previous.endswith(current[:size]):
            return current[size:].lstrip()
    return current


def document_excerpts(db: Session, document_id: uuid.UUID) -> list[RetrievedChunk]:
    """Every body chunk of the document, in order, with the overlap between
    neighbouring chunks of one section removed: the whole document once."""
    rows = db.execute(
        select(
            DocumentChunk.id, DocumentChunk.content, DocumentChunk.page_start, DocumentChunk.page_end,
            DocumentSection.number, DocumentSection.title, DocumentSection.id,
        )
        .join(DocumentSection, DocumentSection.id == DocumentChunk.section_id)
        .where(DocumentChunk.document_id == document_id, DocumentSection.kind == KIND_BODY)
        .order_by(DocumentChunk.position)
    ).all()
    excerpts: list[RetrievedChunk] = []
    previous_text, previous_section = "", None
    for chunk_id, content, page_start, page_end, number, title, section_id in rows:
        text = _without_overlap(previous_text, content, 2 * settings.chunk_overlap) if section_id == previous_section else content
        if text.strip():
            excerpts.append(RetrievedChunk(chunk_id, text, page_start, page_end, number, title, 1.0))
        previous_text, previous_section = content, section_id
    return excerpts


def top_sections(db: Session, document_id: uuid.UUID) -> list[TopSection]:
    """The document's top-level body sections, in order: what SECTION lines describe."""
    rows = db.execute(
        select(DocumentSection.number, DocumentSection.title, DocumentSection.start_page, DocumentSection.level)
        .where(DocumentSection.document_id == document_id, DocumentSection.kind == KIND_BODY)
        .order_by(DocumentSection.position)
    ).all()
    if not rows:
        return []
    top = min(level for *_, level in rows)
    return [TopSection(number, title, start) for number, title, start, level in rows if level == top]


def parts_of(excerpts: list[RetrievedChunk]) -> list[list[int]]:
    """Excerpt indexes in one part if the document fits OVERVIEW_MAX_CHARS,
    otherwise in parts of at most OVERVIEW_PART_CHARS."""
    if sum(len(e.content) for e in excerpts) <= settings.overview_max_chars:
        return [list(range(len(excerpts)))]
    parts: list[list[int]] = [[]]
    size = 0
    for index, excerpt in enumerate(excerpts):
        if parts[-1] and size + len(excerpt.content) > settings.overview_part_chars:
            parts.append([])
            size = 0
        parts[-1].append(index)
        size += len(excerpt.content)
    return parts


def requests_for(excerpts: list[RetrievedChunk]) -> int:
    """Chat requests one overview uses: one, or one per part plus one to combine."""
    parts = len(parts_of(excerpts))
    return 1 if parts == 1 else parts + 1


# --- Checking the reply ------------------------------------------------------------------------

def _cited_line(text: str, excerpts: list[RetrievedChunk]) -> dict | None:
    """The line's text (markers removed) and its citations, or None if it
    cites nothing valid or repeats the prompt."""
    cited = cite(text, excerpts)
    if not cited.citations or repeats_prompt(cited.text):
        return None
    plain = _MARKERS.sub("", cited.text).strip()
    if not plain:
        return None
    return {"text": plain, "citations": cited.citations}


def _good_question(text: str) -> bool:
    return (
        text.endswith("?") and 8 <= len(text) <= MAX_QUESTION_CHARS
        and not _LINK.search(text) and not _MARKERS.search(text) and not repeats_prompt(text)
    )


def parse_reply(reply: str, excerpts: list[RetrievedChunk], sections: list[TopSection]) -> OverviewDraft:
    """The POINT, SECTION and QUESTION lines that pass the checks. Anything
    else in the reply is ignored."""
    draft = OverviewDraft()
    seen_sections: set[int] = set()
    seen_questions: set[str] = set()
    for line in reply.splitlines():
        if point := _POINT.match(line):
            cited = _cited_line(point.group(1), excerpts)
            if cited and len(draft.points) < MAX_POINTS:
                draft.points.append(cited)
        elif section := _SECTION.match(line):
            index = int(section.group(1)) - 1
            if not 0 <= index < len(sections) or index in seen_sections:
                continue  # a section that isn't listed, or a second line for one
            cited = _cited_line(section.group(2), excerpts)
            if cited:
                seen_sections.add(index)
                top = sections[index]
                draft.sections.append({"number": top.number, "title": top.title, "start_page": top.start_page, **cited})
        elif question := _QUESTION.match(line):
            text = " ".join(question.group(1).split())
            if _good_question(text) and text.lower() not in seen_questions:
                seen_questions.add(text.lower())
                draft.questions.append(text)
    draft.sections.sort(key=lambda s: next(i for i, t in enumerate(sections) if t.title == s["title"] and t.number == s["number"]))
    return draft


# --- Checking the questions ------------------------------------------------------------------------

def best_similarity(db: Session, document_id: uuid.UUID, vector) -> float | None:
    """The closest body chunk's cosine similarity to vector, in this document."""
    similarity = (1 - DocumentChunk.embedding.cosine_distance(vector)).label("similarity")
    return db.scalar(
        select(similarity)
        .join(DocumentSection, DocumentSection.id == DocumentChunk.section_id)
        .where(
            DocumentChunk.document_id == document_id,
            DocumentChunk.embedding.is_not(None),
            DocumentSection.kind == KIND_BODY,
        )
        .order_by(similarity.desc())
        .limit(1)
    )


def answerable_questions(session_factory: sessionmaker, ai: AIClient, document_id: uuid.UUID, questions: list[str]) -> list[str]:
    """The questions whose closest chunk passes the cut off, in order, at
    most MAX_QUESTIONS. One embedding request for all of them."""
    if not questions:
        return []
    vectors = ai.embed_batch(questions, "query")
    kept = []
    with session_factory() as db:
        for question, vector in zip(questions, vectors):
            score = best_similarity(db, document_id, vector)
            if score is not None and score >= settings.retrieval_min_similarity:
                kept.append(question)
            if len(kept) == MAX_QUESTIONS:
                break
    logger.info("Overview of document %s: %d of %d suggested questions kept", document_id, len(kept), len(questions))
    return kept


# --- Writing it ------------------------------------------------------------------------------------------

_INSTRUCTION = [{"role": "user", "content": "Write the overview."}]


def _ask(ai: AIClient, prompt: str, models: list[str]) -> str:
    """One overview request. A reply cut off at its limit is still read:
    its last, unfinished line fails the checks like any uncited line."""
    reply = ai.generate(prompt, _INSTRUCTION, settings.ai_max_tokens_overview)
    if reply.truncated:
        logger.warning("Overview reply cut off at max_tokens=%d: unfinished lines are dropped", settings.ai_max_tokens_overview)
    if reply.model:
        models.append(reply.model)
    return reply.text


def _draft(
    ai: AIClient, title: str, excerpts: list[RetrievedChunk], sections: list[TopSection], models: list[str],
    still_writing: Callable[[], None],
) -> OverviewDraft:
    """The checked reply: one request, or one per part plus one to combine.
    models collects which chat model answered each request; still_writing is
    called after each reply."""

    def ask(prompt: str) -> str:
        reply = _ask(ai, prompt, models)
        still_writing()
        return reply

    labels = [s.label for s in sections]
    parts = parts_of(excerpts)
    with longer_timeout(settings.ai_timeout_seconds_overview):
        if len(parts) == 1:
            reply = ask(build_overview_prompt(title, list(enumerate(excerpts)), labels))
            return parse_reply(reply, excerpts, sections)

        drafts = [
            parse_reply(
                ask(build_overview_prompt(title, [(i, excerpts[i]) for i in part], labels, part=n, parts=len(parts))),
                excerpts, sections,
            )
            for n, part in enumerate(parts, start=1)
        ]
        # The parts' points, with their markers written back, to choose from
        candidates = [
            "POINT: " + point["text"] + "".join(f"[{c['marker']}]" for c in point["citations"])
            for draft in drafts for point in draft.points
        ]
        combined = parse_reply(
            ask(build_overview_combine_prompt(title, candidates)), excerpts, sections
        ) if candidates else OverviewDraft()

    merged = OverviewDraft(points=combined.points)
    seen = set()
    for draft in drafts:
        for section in draft.sections:
            key = (section["number"], section["title"])
            if key not in seen:
                seen.add(key)
                merged.sections.append(section)
        merged.questions += [q for q in draft.questions if q not in merged.questions]
    order = {(s.number, s.title): i for i, s in enumerate(sections)}
    merged.sections.sort(key=lambda s: order.get((s["number"], s["title"]), len(order)))
    return merged


def _save(session_factory: sessionmaker, document_id: uuid.UUID, **values) -> bool:
    """Updates the overview row; False if the document is gone."""
    with session_factory() as db, db.begin():
        overview = db.get(DocumentOverview, document_id, with_for_update=True)
        if overview is None:
            return False
        for name, value in values.items():
            setattr(overview, name, value)
    return True


def start_overview(db: Session, document: Document) -> None:
    """Marks the overview as being written (a new row, or the old one
    emptied), in the caller's transaction."""
    overview = db.get(DocumentOverview, document.id)
    if overview is None:
        db.add(DocumentOverview(document_id=document.id, status=OVERVIEW_WRITING, points=[], sections=[], questions=[]))
    else:
        overview.status = OVERVIEW_WRITING
        overview.error_code = None
        overview.updated_at = func.now()  # even if it already said writing: the wait starts now


def _still_writing(session_factory: sessionmaker, document_id: uuid.UUID) -> None:
    """Sets updated_at, so the stuck work check leaves a long overview alone."""
    with session_factory() as db, db.begin():
        db.execute(
            update(DocumentOverview)
            .where(DocumentOverview.document_id == document_id, DocumentOverview.status == OVERVIEW_WRITING)
            .values(updated_at=func.now())
        )


def ensure_overview(document_id: uuid.UUID, ai: AIClient, session_factory: sessionmaker) -> None:
    """After processing: writes the overview unless a ready one exists (a
    document embedded again keeps the overview it has). Never raises."""
    try:
        with session_factory() as db, db.begin():
            document = db.get(Document, document_id, with_for_update=True)
            if document is None or document.status != STATUS_READY:
                return
            existing = db.get(DocumentOverview, document_id)
            if existing is not None and existing.status == OVERVIEW_READY:
                return
            start_overview(db, document)
    except Exception as error:
        logger.error("Overview of document %s could not be started (%s)", document_id, type(error).__name__)
        return
    write_overview(document_id, ai, session_factory)


def write_overview(document_id: uuid.UUID, ai: AIClient, session_factory: sessionmaker) -> None:
    """Writes the overview of a ready document, whose row says writing.
    Runs after the document is ready, in the background. Never raises."""
    try:
        with session_factory() as db:
            document = db.get(Document, document_id)
            if document is None or document.status != STATUS_READY:
                return
            title = document.title
            excerpts = document_excerpts(db, document_id)
            sections = top_sections(db, document_id)
        if not excerpts:
            _save(session_factory, document_id, status=OVERVIEW_UNAVAILABLE, error_code="nothing_cited")
            return

        models: list[str] = []
        try:
            draft = _draft(
                ai, title, excerpts, sections, models, lambda: _still_writing(session_factory, document_id)
            )
            questions = answerable_questions(session_factory, ai, document_id, draft.questions)
        except AIServiceError as error:
            logger.warning("Overview of document %s not written: the AI failed (%s)", document_id, error)
            _save(session_factory, document_id, status=OVERVIEW_UNAVAILABLE, error_code="ai_unavailable")
            return

        if len(draft.points) < MIN_POINTS:
            logger.warning("Overview of document %s not written: %d cited points", document_id, len(draft.points))
            _save(session_factory, document_id, status=OVERVIEW_UNAVAILABLE, error_code="nothing_cited")
            return
        _save(
            session_factory, document_id,
            status=OVERVIEW_READY, error_code=None, points=draft.points, sections=draft.sections,
            questions=questions, chat_model=", ".join(dict.fromkeys(models))[:200] or None, embedding_model=ai.embedding_id,
        )
        logger.info(
            "Overview of document %s: %d points, %d section lines, %d questions",
            document_id, len(draft.points), len(draft.sections), len(questions),
        )
    except Exception as error:  # the database, or something unplanned
        logger.error("Overview of document %s failed unexpectedly (%s)", document_id, type(error).__name__)
        try:
            _save(session_factory, document_id, status=OVERVIEW_UNAVAILABLE, error_code="ai_unavailable")
        except Exception:
            pass


def mark_stuck_overviews(session_factory: sessionmaker, timeout_minutes: int) -> int:
    """Overviews still being written after the timeout can't finish any more
    (the server restarted while writing one): mark them unavailable, so they
    can be retried. Uses the database's clock."""
    cutoff = func.now() - func.make_interval(0, 0, 0, 0, 0, timeout_minutes)
    with session_factory() as db, db.begin():
        stuck = db.scalars(
            update(DocumentOverview)
            .where(DocumentOverview.status == OVERVIEW_WRITING, DocumentOverview.updated_at < cutoff)
            .values(status=OVERVIEW_UNAVAILABLE, error_code="interrupted")
            .returning(DocumentOverview.document_id)
            .execution_options(synchronize_session=False)
        ).all()
    if stuck:
        logger.warning("Marked %d stuck overview(s) as unavailable", len(stuck))
    return len(stuck)
