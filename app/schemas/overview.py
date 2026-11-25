from typing import Literal

from pydantic import BaseModel

from app.schemas.conversation import Citation


class OverviewPoint(BaseModel):
    text: str  # plain text, without markers
    citations: list[Citation]


class OverviewSection(BaseModel):
    number: str | None
    title: str
    start_page: int
    text: str  # one line on what the section covers
    citations: list[Citation]


class OverviewResponse(BaseModel):
    # pending: the document isn't ready yet; writing: being written;
    # ready; unavailable: writing it failed (retry it); missing: never written
    # (a document from before overviews existed; retry it)
    status: Literal["pending", "writing", "ready", "unavailable", "missing"]
    points: list[OverviewPoint] = []  # 4 to 6, most important first
    sections: list[OverviewSection] = []  # one per top-level section
    questions: list[str] = []  # questions the document answers (each checked by retrieval)
    error_code: str | None = None  # unavailable: ai_unavailable or nothing_cited
