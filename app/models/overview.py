import uuid
from datetime import datetime

from sqlalchemy import CheckConstraint, DateTime, ForeignKey, String, func
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base

OVERVIEW_WRITING = "writing"
OVERVIEW_READY = "ready"
OVERVIEW_UNAVAILABLE = "unavailable"
OVERVIEW_STATUSES = (OVERVIEW_WRITING, OVERVIEW_READY, OVERVIEW_UNAVAILABLE)


class DocumentOverview(Base):
    """A document's overview, written once after it is ready: its main
    points and a line per top-level section, each cited like an answer, and
    questions the document answers. Deleted with its document."""

    __tablename__ = "document_overviews"
    __table_args__ = (
        CheckConstraint("status IN ('writing', 'ready', 'unavailable')", name="status_valid"),
    )

    document_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("documents.id", ondelete="CASCADE"), primary_key=True
    )
    status: Mapped[str] = mapped_column(String(20))
    # [{"text", "citations": [citation, ...]}]: most important first. The
    # text has no markers; each citation is shaped like an answer's
    points: Mapped[list[dict]] = mapped_column(JSONB, default=list)
    # [{"number", "title", "start_page", "text", "citations"}]: one per top-level section
    sections: Mapped[list[dict]] = mapped_column(JSONB, default=list)
    # Questions the document answers, each checked by retrieval
    questions: Mapped[list[str]] = mapped_column(JSONB, default=list)
    # Why it is unavailable: ai_unavailable or nothing_cited
    error_code: Mapped[str | None] = mapped_column(String(50))
    # What wrote it: the chat model that answered, and the embedding id that checked the questions
    chat_model: Mapped[str | None] = mapped_column(String(200))
    embedding_model: Mapped[str | None] = mapped_column(String(120))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )
