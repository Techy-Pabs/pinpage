"""Work cut off by a restart, a deploy or a sleeping host: listing documents
marks it interrupted, so it can be retried, and leaves running work alone.
FakeAI and FakeStorage only."""

import logging
import uuid

import pytest
from sqlalchemy import func, select, text, update

from app.core.config import settings
from app.models import Document, DocumentChunk, DocumentOverview
from app.models.document import STATUS_PROCESSING, STATUS_READY
from app.models.overview import OVERVIEW_READY, OVERVIEW_UNAVAILABLE, OVERVIEW_WRITING
from app.services.overview import ensure_overview
from app.services.processing import process_document
from tests.pdfs import LONG_TEXT, text_pdf

HANDBOOK = text_pdf([f"{n}. Topic {name}\n{LONG_TEXT}" for n, name in enumerate(["Welcome", "Pay", "Leave"], start=1)])
REPLY = "POINT: Staff are welcome. [S1]\nPOINT: Pay is monthly. [S2]"


@pytest.fixture(autouse=True)
def timeout(monkeypatch):
    monkeypatch.setattr(settings, "processing_timeout_minutes", 15)


@pytest.fixture
def alice(auth_headers):
    return auth_headers("alice@example.com")


class CutOff(BaseException):
    """The process dying mid task: nothing in the app catches it, so nothing
    gets to mark the document failed."""


def age(db, model, minutes: int) -> None:
    db.execute(update(model).values(updated_at=text(f"now() - interval '{minutes} minutes'")))
    db.commit()


def upload(client, headers) -> uuid.UUID:
    response = client.post("/documents", headers=headers, files={"file": ("handbook.pdf", HANDBOOK, "application/pdf")})
    assert response.status_code == 202, response.text
    return uuid.UUID(response.json()["id"])


def listed(client, headers, document_id) -> dict:
    response = client.get("/documents", headers=headers)
    assert response.status_code == 200, response.text
    return next(d for d in response.json() if d["id"] == str(document_id))


def process_until_cut_off(document_id, storage, ai, session_factory, monkeypatch) -> None:
    """Processes the document in a process that dies after one embedding batch."""
    monkeypatch.setattr(settings, "embedding_batch_size", 1)
    real_embed = ai.embed_batch
    calls = []

    def embed(texts, mode):
        calls.append(mode)
        if len(calls) == 2:
            raise CutOff
        return real_embed(texts, mode)

    with monkeypatch.context() as patch:
        patch.setattr(ai, "embed_batch", embed)
        with pytest.raises(CutOff):
            process_document(document_id, storage, ai, session_factory)


def embedded_chunks(db) -> int:
    return db.scalar(select(func.count()).select_from(DocumentChunk).where(DocumentChunk.embedding.is_not(None)))


def test_a_cut_off_document_is_listed_as_interrupted_and_can_be_retried(
    client, db, session_factory, alice, make_document, fake_storage, fake_ai, monkeypatch
):
    document_id = make_document(data=HANDBOOK).id
    process_until_cut_off(document_id, fake_storage, fake_ai, session_factory, monkeypatch)
    assert listed(client, alice, document_id)["status"] == "processing"  # too recent to judge
    assert client.post(f"/documents/{document_id}/retry", headers=alice).status_code == 409
    assert embedded_chunks(db) == 1

    age(db, Document, 16)
    document = listed(client, alice, document_id)

    # What the library offers "Try again" for
    assert (document["status"], document["error_code"], document["stage"]) == ("failed", "interrupted", None)
    assert document["error_message"] == "Processing was interrupted. Try again."
    db.rollback()
    assert embedded_chunks(db) == 1  # kept, so the retry resumes from there

    assert client.post(f"/documents/{document_id}/retry", headers=alice).status_code == 202
    assert listed(client, alice, document_id)["status"] == "ready"


def test_listing_leaves_recent_and_finished_documents_alone(client, db, alice, make_document):
    recent = make_document(status=STATUS_PROCESSING)
    age(db, Document, 14)
    ready = make_document(status=STATUS_READY)
    db.execute(update(Document).where(Document.id == ready.id).values(updated_at=text("now() - interval '1 day'")))
    db.commit()

    assert listed(client, alice, recent.id)["status"] == "processing"
    assert listed(client, alice, ready.id)["status"] == "ready"


def test_a_cut_off_overview_is_marked_on_listing_and_can_be_retried(client, db, alice, fake_ai, monkeypatch):
    monkeypatch.setattr(settings, "retrieval_min_similarity", -1.0)
    document_id = upload(client, alice)
    db.add(DocumentOverview(document_id=document_id, status=OVERVIEW_WRITING, points=[], sections=[], questions=[]))
    db.commit()
    path = f"/documents/{document_id}/overview"

    listed(client, alice, document_id)
    assert client.get(path, headers=alice).json()["status"] == OVERVIEW_WRITING  # too recent to judge

    age(db, DocumentOverview, 16)
    assert listed(client, alice, document_id)["status"] == "ready"  # the document itself is fine
    overview = client.get(path, headers=alice).json()
    assert (overview["status"], overview["error_code"]) == (OVERVIEW_UNAVAILABLE, "interrupted")

    fake_ai.replies = [REPLY]
    assert client.post(f"{path}/retry", headers=alice).status_code == 202
    assert client.get(path, headers=alice).json()["status"] == OVERVIEW_READY


def test_a_failing_check_doesnt_stop_the_list(client, alice, make_document, monkeypatch, caplog):
    document = make_document(status=STATUS_READY)

    def fail(*args):
        raise RuntimeError("secret detail")

    monkeypatch.setattr("app.services.stuck_work.mark_stuck_documents", fail)
    with caplog.at_level(logging.ERROR):
        assert listed(client, alice, document.id)["status"] == "ready"

    assert "Check for stuck documents failed (RuntimeError)" in caplog.text
    assert "secret detail" not in caplog.text


# --- Work still running keeps its row recent -------------------------------------------------------------

def test_every_embedding_batch_shows_the_document_is_alive(client, db, session_factory, alice, fake_ai, monkeypatch):
    """Each batch finds the document almost timed out. Saving it resets the
    wait, so listing between batches never marks it."""
    monkeypatch.setattr(settings, "embedding_batch_size", 1)
    real_embed = fake_ai.embed_batch
    minutes_silent = []

    def embed(texts, mode):
        with session_factory() as other:
            silent = other.scalar(select(func.extract("epoch", func.now() - Document.updated_at) / 60))
            minutes_silent.append(float(silent))
            age(other, Document, 14)
        return real_embed(texts, mode)

    monkeypatch.setattr(fake_ai, "embed_batch", embed)
    document_id = upload(client, alice)

    assert len(minutes_silent) >= 3
    assert max(minutes_silent) < 1
    assert listed(client, alice, document_id)["status"] == "ready"


def test_every_overview_reply_shows_it_is_alive(client, db, session_factory, alice, fake_ai, monkeypatch):
    document_id = upload(client, alice)
    # Left over from work cut off long ago: starting again resets its wait too
    db.add(DocumentOverview(document_id=document_id, status=OVERVIEW_WRITING, points=[], sections=[], questions=[]))
    db.commit()
    age(db, DocumentOverview, 60)
    monkeypatch.setattr(settings, "overview_max_chars", 10)
    monkeypatch.setattr(settings, "overview_part_chars", 10)
    real_generate = fake_ai.generate
    minutes_silent = []

    def generate(*args, **kwargs):
        with session_factory() as other:
            silent = other.scalar(select(func.extract("epoch", func.now() - DocumentOverview.updated_at) / 60))
            minutes_silent.append(float(silent))
            age(other, DocumentOverview, 14)
        return real_generate(*args, **kwargs)

    monkeypatch.setattr(fake_ai, "generate", generate)
    fake_ai.replies = [REPLY] * 10
    ensure_overview(document_id, fake_ai, session_factory)

    assert len(minutes_silent) >= 3  # the parts, and one to combine them
    assert max(minutes_silent) < 1
