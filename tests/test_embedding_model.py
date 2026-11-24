"""Which embedding model embedded each document, and what happens when the
model changes: documents embedded by another model (or the local fake AI)
are never searched with mismatched query vectors, are embedded again when
retried or by python -m app.cli.reembed, and a retired model is reported as
an ERROR, not a passing failure. FakeAI and FakeStorage only; nothing here
contacts OpenRouter or R2."""

import logging
import uuid

import httpx
import openai
import pytest
from pydantic import SecretStr
from sqlalchemy import func, select, update
from fastapi.testclient import TestClient

from app.cli import reembed
from app.core.config import settings
from app.dependencies import get_ai
from app.main import app
from app.models import Document, DocumentChunk, Message, QuestionUsage
from app.models.document import STATUS_FAILED, STATUS_READY
from app.services import modes
from app.services.ai import (
    FAKE_EMBEDDING_ID,
    AIServiceError,
    FakeAI,
    OpenRouterAI,
    embedding_id,
    embedding_prefixes,
)
from app.services.processing import count_stale_documents, is_stale
from tests.pdfs import LONG_TEXT, outlined_pdf

NEW_MODEL = "test/new-embedder"
OLD_MODEL = "test/old-embedder"


class RealAI(FakeAI):
    """Stands in for OpenRouterAI with a given embedding model: fixed
    vectors, not fake, and its own embedding id."""

    is_fake = False

    def __init__(self, embedding: str = NEW_MODEL):
        super().__init__()
        self.embedding_id = embedding


@pytest.fixture
def alice(auth_headers):
    return auth_headers("alice@example.com")


@pytest.fixture
def use_ai():
    def _use(ai):
        app.dependency_overrides[get_ai] = lambda: ai
        return ai

    return _use


@pytest.fixture
def handbook(client, alice):
    """upload() -> the id of a small handbook, processed by whichever AI the app uses."""
    data = outlined_pdf(
        [f"1 Leave\nStaff get 20 days of annual leave. {LONG_TEXT}", f"2 Pay\nSalaries are paid monthly. {LONG_TEXT}"],
        [("1 Leave", 1, 1), ("2 Pay", 1, 2)],
    )

    def upload():
        response = client.post("/documents", headers=alice, files={"file": ("handbook.pdf", data, "application/pdf")})
        assert response.status_code == 202
        return uuid.UUID(response.json()["id"])

    return upload


def chunks_of(db, document_id) -> int:
    db.expire_all()
    return db.scalar(select(func.count()).select_from(DocumentChunk).where(DocumentChunk.document_id == document_id))


def embedded_count(db, document_id) -> int:
    db.expire_all()
    return db.scalar(
        select(func.count()).select_from(DocumentChunk)
        .where(DocumentChunk.document_id == document_id, DocumentChunk.embedding.is_not(None))
    )


def document_embeds(ai) -> int:
    return sum(len(call["texts"]) for call in ai.embed_calls if call["mode"] == "document")


def ask(client, headers, document_id, question="How many days of annual leave do staff get?"):
    conversation = client.post(f"/documents/{document_id}/conversations", headers=headers).json()["id"]
    return client.post(f"/conversations/{conversation}/messages", headers=headers, json={"content": question})


# --- Recording the model ----------------------------------------------------------------------------

def test_a_document_records_the_embedding_id_of_the_ai_that_embedded_it(db, handbook, use_ai):
    use_ai(RealAI())

    document_id = handbook()

    assert db.get(Document, document_id).embedding_model == NEW_MODEL


def test_the_fake_ai_records_its_own_id(db, handbook):
    document_id = handbook()  # the tests' FakeAI

    assert db.get(Document, document_id).embedding_model == FAKE_EMBEDDING_ID == "local-fake"


def test_a_partly_embedded_document_from_another_model_is_embedded_again_in_full(db, client, alice, handbook, use_ai, monkeypatch):
    monkeypatch.setattr(settings, "embedding_batch_size", 1)
    old = use_ai(RealAI(OLD_MODEL))
    old.fail_after_batches = 1  # one batch saved, then the old model goes down
    document_id = handbook()
    assert (db.get(Document, document_id).embedding_model, embedded_count(db, document_id)) == (OLD_MODEL, 1)
    chunks = chunks_of(db, document_id)
    assert chunks >= 2

    new = use_ai(RealAI(NEW_MODEL))
    assert client.post(f"/documents/{document_id}/retry", headers=alice).status_code == 202

    db.expire_all()
    document = db.get(Document, document_id)
    assert (document.status, document.embedding_model) == (STATUS_READY, NEW_MODEL)
    assert document_embeds(new) == chunks  # every chunk, the old model's one included
    assert embedded_count(db, document_id) == chunks


# --- Asking ------------------------------------------------------------------------------------------

def test_a_document_embedded_by_another_model_is_refused_until_retried(db, client, alice, handbook, use_ai, monkeypatch):
    monkeypatch.setattr(settings, "retrieval_min_similarity", -1.0)
    use_ai(RealAI(OLD_MODEL))
    document_id = handbook()

    new = use_ai(RealAI(NEW_MODEL))
    new.reply = "Staff get 20 days [S1]."
    refused = ask(client, alice, document_id)

    assert refused.status_code == 409
    assert refused.json()["error"] == {
        "code": "embedding_model_changed",
        "message": "This document was prepared with an embedding model Pinpage no longer uses. "
        "Retry it from the library to prepare it again.",
    }
    assert new.embed_calls == [] and new.reply_calls == []  # no query vector of the new model meets old vectors
    db.expire_all()
    assert db.scalar(select(func.count()).select_from(Message)) == 0
    assert db.scalar(select(func.count()).select_from(QuestionUsage)) == 0

    assert client.post(f"/documents/{document_id}/retry", headers=alice).status_code == 202
    answered = ask(client, alice, document_id)
    assert answered.status_code == 201 and answered.json()["content"] == "Staff get 20 days [S1]."


def test_the_answering_code_refuses_it_to_every_caller(db, alice, handbook, use_ai):
    use_ai(RealAI(OLD_MODEL))
    document = db.get(Document, handbook())
    new = RealAI(NEW_MODEL)

    with pytest.raises(modes.EmbeddingMismatch) as raised:
        modes.answer_message(db, new, document.uploaded_by, document, [], "How many days of leave?", False)

    assert raised.value.embedded_by == OLD_MODEL and raised.value.fake is False
    assert new.embed_calls == []


# --- Retrying, and needs_reembedding --------------------------------------------------------------------

def test_a_stale_ready_document_can_be_retried_without_counting_again(db, client, alice, handbook, use_ai, monkeypatch):
    use_ai(RealAI(OLD_MODEL))
    document_id = handbook()
    monkeypatch.setattr(settings, "max_documents_per_workspace", 1)  # the workspace is full
    use_ai(RealAI(NEW_MODEL))

    response = client.post(f"/documents/{document_id}/retry", headers=alice)

    assert response.status_code == 202
    assert db.get(Document, document_id).embedding_model == NEW_MODEL


def test_a_ready_document_of_the_current_model_still_cannot_be_retried(client, alice, handbook, use_ai):
    use_ai(RealAI(NEW_MODEL))
    document_id = handbook()

    response = client.post(f"/documents/{document_id}/retry", headers=alice)

    assert response.json()["error"]["code"] == "retry_not_allowed"


def test_needs_reembedding_says_which_documents_must_be_prepared_again(db, client, alice, handbook, use_ai):
    use_ai(RealAI(OLD_MODEL))
    stale_id = handbook()
    use_ai(RealAI(NEW_MODEL))

    listed = {d["id"]: d["needs_reembedding"] for d in client.get("/documents", headers=alice).json()}
    assert listed == {str(stale_id): True}
    assert client.get(f"/documents/{stale_id}", headers=alice).json()["needs_reembedding"] is True

    client.post(f"/documents/{stale_id}/retry", headers=alice)
    assert client.get(f"/documents/{stale_id}", headers=alice).json()["needs_reembedding"] is False

    # The local fake AI may search anything, so nothing needs preparing for it
    use_ai(RealAI(OLD_MODEL)).is_fake = True
    assert client.get(f"/documents/{stale_id}", headers=alice).json()["needs_reembedding"] is False


def test_only_ready_documents_need_reembedding(db, alice, make_document, session_factory):
    new = RealAI(NEW_MODEL)
    for status in ("processing", STATUS_FAILED, STATUS_READY):
        document = make_document(status=status)
        db.execute(update(Document).where(Document.id == document.id).values(embedding_model=OLD_MODEL))
        db.commit()
        db.refresh(document)
        assert is_stale(document, new) is (status == STATUS_READY)
    assert count_stale_documents(session_factory, new) == 1
    assert count_stale_documents(session_factory, RealAI(OLD_MODEL)) == 0


def test_startup_warns_about_documents_to_embed_again(db, client, alice, handbook, use_ai, caplog):
    use_ai(RealAI(OLD_MODEL))
    handbook()
    use_ai(RealAI(NEW_MODEL))

    with caplog.at_level(logging.WARNING, logger="app.main"), TestClient(app):
        pass

    assert "1 ready document(s) were embedded by another model than test/new-embedder" in caplog.text


# --- The embedding prefixes ---------------------------------------------------------------------------

def test_prefixes_come_from_the_model_table_unless_overridden():
    assert embedding_prefixes("nvidia/nemotron-3.5-embed-1b:free") == {"query": "", "document": ""}  # measured
    assert embedding_prefixes("nvidia/nemotron-3-embed-1b:free") == {"query": "query: ", "document": "passage: "}
    assert embedding_prefixes("nvidia/nemotron-3.5-embed-1b:free", "text") == {"query": "query: ", "document": "passage: "}
    assert embedding_prefixes("nvidia/nemotron-3-embed-1b:free", "none") == {"query": "", "document": ""}
    assert embedding_prefixes("someone/else", "text") == {"query": "query: ", "document": "passage: "}
    assert embedding_prefixes("someone/else") == {"query": "", "document": ""}


def test_the_embedding_id_names_the_model_and_its_prefixes():
    model = "nvidia/nemotron-3.5-embed-1b:free"

    assert embedding_id(model, embedding_prefixes(model)) == model  # no prefixes: just the model
    assert embedding_id(model, embedding_prefixes(model, "text")) == "nvidia/nemotron-3.5-embed-1b:free [query:/passage:]"


def make_openrouter(error, prefix="auto"):
    calls = []

    def respond(**kwargs):
        calls.append(kwargs)
        raise error

    ai = OpenRouterAI(
        api_key=SecretStr("sk-test"), base_url="https://openrouter.ai/api/v1",
        chat_models=["chat/primary", "chat/fallback"], embedding_model="nvidia/nemotron-3.5-embed-1b:free",
        dimensions=4, timeout_seconds=45, max_tokens=100,
        pacer=type("Pacer", (), {"wait": lambda self: None})(), embedding_prefix=prefix,
    )
    from types import SimpleNamespace

    ai._client = SimpleNamespace(
        embeddings=SimpleNamespace(create=respond), chat=SimpleNamespace(completions=SimpleNamespace(create=respond)),
    )
    return ai, calls


def gone(status):
    request = httpx.Request("POST", "https://openrouter.ai/api/v1/embeddings")
    return openai.APIStatusError("gone", response=httpx.Response(status, request=request), body={"error": {"code": status}})


def test_without_prefixes_the_text_is_sent_as_it_is():
    ai, calls = make_openrouter(gone(500))  # Nemotron 3.5 Embed: none

    with pytest.raises(AIServiceError):
        ai.embed_batch(["How much leave?"], "query")

    assert calls[0]["input"] == ["How much leave?"]
    assert ai.embedding_id == "nvidia/nemotron-3.5-embed-1b:free"


# --- A retired model --------------------------------------------------------------------------------------

@pytest.mark.parametrize("status", [404, 410])
def test_a_retired_embedding_model_is_an_error_naming_it_with_no_second_attempt(status, caplog):
    ai, calls = make_openrouter(gone(status))

    with caplog.at_level(logging.WARNING, logger="app.services.ai"), pytest.raises(AIServiceError) as raised:
        ai.embed_batch(["Staff get 20 days."], "document")

    assert len(calls) == 1 and raised.value.retryable is False
    errors = [r for r in caplog.records if r.levelno == logging.ERROR]
    assert len(errors) == 1
    assert "nvidia/nemotron-3.5-embed-1b:free is retired or unknown at the provider" in errors[0].getMessage()
    assert "AI_EMBEDDING_MODEL" in errors[0].getMessage()


def test_a_retired_chat_model_names_the_models_asked(caplog):
    ai, calls = make_openrouter(gone(410))

    with caplog.at_level(logging.ERROR, logger="app.services.ai"), pytest.raises(AIServiceError):
        ai.generate("System", [{"role": "user", "content": "Hi"}])

    assert len(calls) == 1
    assert "chat/primary, chat/fallback is retired or unknown" in caplog.text


# --- python -m app.cli.reembed ----------------------------------------------------------------------------

def run_reembed(ai, fake_storage, session_factory, yes=True, answers=("y",)):
    printed: list[str] = []
    replies = list(answers)
    code = reembed.run(
        yes=yes, ai=ai, storage=fake_storage, session_factory=session_factory,
        ask=lambda prompt: replies.pop(0), out=printed.append,
    )
    return code, printed


def test_reembed_lists_the_stale_documents_and_their_requests_then_asks(db, handbook, use_ai, fake_storage, session_factory):
    use_ai(RealAI(OLD_MODEL))
    document_id = handbook()
    new = RealAI(NEW_MODEL)

    code, printed = run_reembed(new, fake_storage, session_factory, yes=False, answers=["n"])

    assert code == reembed.NOT_ALL_DONE
    assert printed[1] == "Embedding with: test/new-embedder"
    assert printed[2] == "1 document to embed again:"
    assert f"({document_id})" in printed[3] and "1 request, embedded by test/old-embedder" in printed[3]
    assert printed[4] == "This uses about 1 real AI request from the free daily allowance."
    assert printed[-1] == "Cancelled. No AI request was made."
    assert new.embed_calls == []
    assert db.get(Document, document_id).embedding_model == OLD_MODEL


def test_reembed_with_yes_embeds_every_stale_document_again(db, client, auth_headers, handbook, use_ai, fake_storage, session_factory):
    use_ai(RealAI(OLD_MODEL))
    first = handbook()
    chunks = chunks_of(db, first)
    new = RealAI(NEW_MODEL)

    code, printed = run_reembed(new, fake_storage, session_factory)

    assert code == reembed.DONE
    assert printed[-1] == "Embedded again: 1 of 1."
    db.expire_all()
    assert db.get(Document, first).embedding_model == NEW_MODEL
    assert document_embeds(new) == chunks
    assert run_reembed(new, fake_storage, session_factory)[1][-1] == "No document needs embedding again."


def test_reembed_stops_when_the_ai_is_out(db, handbook, use_ai, fake_storage, session_factory):
    use_ai(RealAI(OLD_MODEL))
    document_id = handbook()
    new = RealAI(NEW_MODEL)
    new.fail_on = {"embed"}

    code, printed = run_reembed(new, fake_storage, session_factory)

    assert code == reembed.NOT_ALL_DONE
    assert any("failed (ai_unavailable)" in line for line in printed)
    assert "Stopped: the AI couldn't embed it." in printed[-2]
    assert db.get(Document, document_id).status == STATUS_FAILED  # retryable, from the library or again here


def test_reembed_has_nothing_to_do_for_the_fake_ai(handbook, use_ai, fake_storage, session_factory):
    use_ai(RealAI(OLD_MODEL))
    handbook()

    code, printed = run_reembed(FakeAI(), fake_storage, session_factory)

    assert (code, printed[-1]) == (reembed.DONE, "No document needs embedding again.")
