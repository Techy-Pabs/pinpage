"""Embed again every ready document that was embedded by another embedding
model (or the local fake AI), so questions about it work with the model
now in use.

Usage:
    python -m app.cli.reembed          # lists them and the requests it would use, then asks
    python -m app.cli.reembed --yes    # no question

Each document is retried in turn, as POST /documents/{id}/retry would: all
its embeddings are redone with AI_EMBEDDING_MODEL. That spends real AI
requests (one per EMBEDDING_BATCH_SIZE chunks of each document) from the
free daily allowance, so nothing is sent before the list is shown and
confirmed. A document can also be retried on its own from the library.
"""

import argparse
import logging
import math
import sys
import uuid
from collections.abc import Callable
from dataclasses import dataclass

from sqlalchemy import func, select
from sqlalchemy.orm import sessionmaker

from app.cli.users import database_label
from app.core.config import settings
from app.models import Document, DocumentChunk
from app.models.document import STATUS_READY
from app.services.ai import AIClient
from app.services.processing import is_stale, process_document, restart_processing
from app.services.storage import Storage

DONE = 0
NOT_ALL_DONE = 1


@dataclass
class Stale:
    id: uuid.UUID
    title: str
    embedded_by: str
    chunks: int

    @property
    def requests(self) -> int:
        return max(1, math.ceil(self.chunks / settings.embedding_batch_size))


def stale_documents(session_factory: sessionmaker, ai: AIClient) -> list[Stale]:
    """Every ready document ai can't search, in any workspace, oldest first."""
    if ai.is_fake:
        return []  # the local fake AI may search anything
    with session_factory() as db:
        chunks = (
            select(func.count()).select_from(DocumentChunk).where(DocumentChunk.document_id == Document.id)
        ).scalar_subquery()
        rows = db.execute(
            select(Document.id, Document.title, Document.embedding_model, chunks)
            .where(
                Document.status == STATUS_READY,
                Document.embedding_model.is_not(None),
                Document.embedding_model != ai.embedding_id,
            )
            .order_by(Document.created_at, Document.id)
        ).all()
    return [Stale(id, title, embedded_by, count) for id, title, embedded_by, count in rows]


def run(
    *, yes: bool, ai: AIClient, storage: Storage, session_factory: sessionmaker,
    ask: Callable[[str], str] = input, out: Callable[[str], None] = print,
) -> int:
    out(f"Database: {database_label()}")
    out(f"Embedding with: {ai.embedding_id}")
    stale = stale_documents(session_factory, ai)
    if not stale:
        out("No document needs embedding again.")
        return DONE

    total = sum(document.requests for document in stale)
    out(f"{len(stale)} document{'' if len(stale) == 1 else 's'} to embed again:")
    for document in stale:
        out(
            f"  {document.title[:60]}  ({document.id}): {document.chunks} chunks, "
            f"{document.requests} request{'' if document.requests == 1 else 's'}, embedded by {document.embedded_by}"
        )
    out(f"This uses about {total} real AI request{'' if total == 1 else 's'} from the free daily allowance.")
    if not yes:
        answer = ask("Go ahead? [y/N] ")
        if answer.strip().lower() not in ("y", "yes"):
            out("Cancelled. No AI request was made.")
            return NOT_ALL_DONE

    done = 0
    for document in stale:
        with session_factory() as db, db.begin():
            current = db.get(Document, document.id, with_for_update=True)
            if current is None or not is_stale(current, ai):
                out(f"  {document.title[:60]}: no longer needs it, skipped")
                continue
            restart_processing(db, current)
        process_document(document.id, storage, ai, session_factory)
        with session_factory() as db:
            result = db.get(Document, document.id)
        if result is not None and result.status == STATUS_READY:
            done += 1
            out(f"  {document.title[:60]}: ready")
            continue
        code = result.error_code if result is not None else "deleted"
        out(f"  {document.title[:60]}: failed ({code})")
        if code == "ai_unavailable":
            # The AI (or today's allowance) is out: the rest would fail the same way
            out("Stopped: the AI couldn't embed it. Retry later, here or from the library.")
            break

    out(f"Embedded again: {done} of {len(stale)}.")
    return DONE if done == len(stale) else NOT_ALL_DONE


def main(argv: list[str] | None = None) -> int:
    logging.basicConfig(level=logging.WARNING, format="%(levelname)s: %(name)s: %(message)s")
    parser = argparse.ArgumentParser(description="Embed again the documents another embedding model embedded.")
    parser.add_argument("--yes", action="store_true", help="Don't ask for confirmation")
    args = parser.parse_args(argv)

    from app.db.session import SessionLocal
    from app.services.ai import default_ai
    from app.services.storage import default_storage

    if settings.ai_provider == "openrouter" and settings.openrouter_api_key is None:
        print("Can't run: OPENROUTER_API_KEY is not set.")
        return NOT_ALL_DONE
    return run(yes=args.yes, ai=default_ai(), storage=default_storage(), session_factory=SessionLocal)


if __name__ == "__main__":
    sys.exit(main())
