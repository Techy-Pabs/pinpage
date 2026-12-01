"""The Alembic migrations, run for real against their own empty database.

The other tests build tables straight from the models, so without this
test a broken migration would only show up when the app starts.
"""

from pathlib import Path

import pytest
from alembic import command
from alembic.autogenerate import compare_metadata
from alembic.config import Config
from alembic.migration import MigrationContext
from sqlalchemy import create_engine, inspect, text

from app.core.config import settings
from app.db.base import Base
from tests.conftest import DEV_DATABASE_URL, create_database_if_missing

ALEMBIC_INI = Path(__file__).resolve().parents[1] / "alembic.ini"
USERS_REVISION = "bf4bd5376b01"
WORKSPACES_REVISION = "0da6b09ad8ef"
DOCUMENTS_REVISION = "7c2e9a41d5b3"
PAGES_REVISION = "a3f1c8e6b902"
CHUNKS_REVISION = "c5d2e7f84a16"
CONVERSATIONS_REVISION = "e8b3f0a2c7d4"
USAGE_REVISION = "f4a9c1d6e2b8"
SECTION_KIND_REVISION = "0b6d3e9f1a57"
MESSAGE_MODE_REVISION = "1c8e5a7b3d90"
FAKE_AI_MARK_REVISION = "5e7a2c9d4b61"
STAGE_REVISION = "9d4f6b2a8c13"
EMBEDDING_MODEL_REVISION = "b8e1f3a6c2d7"
OVERVIEW_REVISION = "c3d9e5f1a7b4"
WORKED_REVISION = "d4e8a2c6f9b1"
M1_TABLES = {"users", "workspaces", "workspace_members", "documents", "document_pages"}
RUN_A_TABLES = M1_TABLES | {"document_sections", "document_chunks"}
CONVERSATION_TABLES = RUN_A_TABLES | {"conversations", "messages"}
USAGE_TABLES = CONVERSATION_TABLES | {"question_usage"}
ALL_TABLES = USAGE_TABLES | {"document_overviews"}
MIGRATIONS_DATABASE = f"{DEV_DATABASE_URL.database}_migrations_test"
assert MIGRATIONS_DATABASE != DEV_DATABASE_URL.database


def drop_database(name: str) -> None:
    admin_engine = create_engine(DEV_DATABASE_URL.set(database="postgres"), isolation_level="AUTOCOMMIT")
    with admin_engine.connect() as conn:
        conn.execute(text(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)'))
    admin_engine.dispose()


@pytest.fixture
def migrations_engine(monkeypatch):
    """A brand new empty database, with Alembic pointed at it."""
    drop_database(MIGRATIONS_DATABASE)
    create_database_if_missing(MIGRATIONS_DATABASE)
    url = DEV_DATABASE_URL.set(database=MIGRATIONS_DATABASE)
    # alembic/env.py reads the URL from settings, so point it here
    monkeypatch.setattr(settings, "database_url", url.render_as_string(hide_password=False))
    engine = create_engine(url)
    yield engine
    engine.dispose()
    drop_database(MIGRATIONS_DATABASE)


@pytest.fixture
def alembic_config():
    return Config(str(ALEMBIC_INI))


def tables(engine) -> set[str]:
    return set(inspect(engine).get_table_names()) - {"alembic_version"}


def test_upgrade_matches_the_models(migrations_engine, alembic_config):
    command.upgrade(alembic_config, "head")

    assert tables(migrations_engine) == ALL_TABLES
    with migrations_engine.connect() as conn:
        differences = compare_metadata(MigrationContext.configure(conn), Base.metadata)
    assert differences == []  # the migrations build exactly what the models describe


def test_upgrade_downgrade_and_upgrade_again(migrations_engine, alembic_config):
    command.upgrade(alembic_config, "head")
    assert tables(migrations_engine) == ALL_TABLES

    command.downgrade(alembic_config, "-1")  # undo only the email index ignoring case
    assert tables(migrations_engine) == ALL_TABLES

    command.downgrade(alembic_config, "-1")  # then only the worked answer mode
    assert tables(migrations_engine) == ALL_TABLES

    command.downgrade(alembic_config, "-1")  # then only the overviews
    assert tables(migrations_engine) == USAGE_TABLES

    command.downgrade(alembic_config, "-1")  # then only the recorded embedding model
    assert tables(migrations_engine) == USAGE_TABLES

    command.downgrade(alembic_config, "-1")  # then only the processing stage
    assert tables(migrations_engine) == USAGE_TABLES

    command.downgrade(alembic_config, "-1")  # then only the fake embeddings mark
    assert tables(migrations_engine) == USAGE_TABLES

    command.downgrade(alembic_config, "-1")  # then only the message mode migration
    assert tables(migrations_engine) == USAGE_TABLES

    command.downgrade(alembic_config, "-1")  # then only the section kind migration
    assert tables(migrations_engine) == USAGE_TABLES

    command.downgrade(alembic_config, "-1")  # then only the question usage migration
    assert tables(migrations_engine) == CONVERSATION_TABLES

    command.downgrade(alembic_config, "-1")  # then only the conversations migration
    assert tables(migrations_engine) == RUN_A_TABLES

    command.downgrade(alembic_config, "-1")  # then only the sections and chunks migration
    assert tables(migrations_engine) == M1_TABLES

    command.downgrade(alembic_config, "-1")  # then only the pages migration
    assert tables(migrations_engine) == {"users", "workspaces", "workspace_members", "documents"}

    command.downgrade(alembic_config, "-1")  # then only the documents migration
    assert tables(migrations_engine) == {"users", "workspaces", "workspace_members"}

    command.downgrade(alembic_config, "-1")  # then only the workspaces migration
    assert tables(migrations_engine) == {"users"}

    command.downgrade(alembic_config, "base")
    assert tables(migrations_engine) == set()

    command.upgrade(alembic_config, "head")
    assert tables(migrations_engine) == ALL_TABLES


def test_downgrading_workspaces_keeps_existing_users(migrations_engine, alembic_config):
    command.upgrade(alembic_config, "head")
    with migrations_engine.begin() as conn:
        conn.execute(text(
            "INSERT INTO users (id, email, password_hash) "
            "VALUES (gen_random_uuid(), 'alice@example.com', 'x')"
        ))

    command.downgrade(alembic_config, USERS_REVISION)

    with migrations_engine.connect() as conn:
        assert conn.scalar(text("SELECT email FROM users")) == "alice@example.com"


def test_downgrading_documents_keeps_users_and_workspaces(migrations_engine, alembic_config):
    command.upgrade(alembic_config, "head")
    with migrations_engine.begin() as conn:
        conn.execute(text(
            "INSERT INTO users (id, email, password_hash) "
            "VALUES (gen_random_uuid(), 'alice@example.com', 'x')"
        ))
        conn.execute(text("INSERT INTO workspaces (id, name, kind) VALUES (gen_random_uuid(), 'Personal', 'personal')"))

    command.downgrade(alembic_config, WORKSPACES_REVISION)

    assert tables(migrations_engine) == {"users", "workspaces", "workspace_members"}
    with migrations_engine.connect() as conn:
        assert conn.scalar(text("SELECT count(*) FROM users")) == 1
        assert conn.scalar(text("SELECT count(*) FROM workspaces")) == 1


def test_downgrading_pages_keeps_documents(migrations_engine, alembic_config):
    command.upgrade(alembic_config, "head")
    with migrations_engine.begin() as conn:
        conn.execute(text(
            "INSERT INTO users (id, email, password_hash) VALUES (gen_random_uuid(), 'alice@example.com', 'x')"
        ))
        workspace_id = conn.scalar(text(
            "INSERT INTO workspaces (id, name, kind) VALUES (gen_random_uuid(), 'Personal', 'personal') RETURNING id"
        ))
        conn.execute(
            text(
                "INSERT INTO documents (id, workspace_id, title, original_filename, storage_key, "
                "size_bytes, sha256, status) VALUES (gen_random_uuid(), :w, 't', 't.pdf', 'k', 1, "
                "repeat('a', 64), 'processing')"
            ),
            {"w": workspace_id},
        )

    command.downgrade(alembic_config, DOCUMENTS_REVISION)

    assert "document_pages" not in tables(migrations_engine)
    with migrations_engine.connect() as conn:
        assert conn.scalar(text("SELECT count(*) FROM documents")) == 1


def test_chunks_have_a_halfvec_embedding_with_an_hnsw_cosine_index(migrations_engine, alembic_config):
    command.upgrade(alembic_config, "head")

    with migrations_engine.connect() as conn:
        column_type = conn.scalar(text(
            "SELECT format_type(atttypid, atttypmod) FROM pg_attribute "
            "WHERE attrelid = 'document_chunks'::regclass AND attname = 'embedding'"
        ))
        index = conn.scalar(text(
            "SELECT indexdef FROM pg_indexes WHERE indexname = 'ix_document_chunks_embedding_hnsw'"
        ))
    assert column_type == "halfvec(2048)"
    assert "USING hnsw" in index and "halfvec_cosine_ops" in index
    assert "ix_document_chunks_document_id" in {i["name"] for i in inspect(migrations_engine).get_indexes("document_chunks")}


def test_downgrading_sections_and_chunks_keeps_pages(migrations_engine, alembic_config):
    command.upgrade(alembic_config, "head")

    command.downgrade(alembic_config, PAGES_REVISION)

    assert tables(migrations_engine) == M1_TABLES


def test_downgrading_conversations_keeps_chunks(migrations_engine, alembic_config):
    command.upgrade(alembic_config, "head")

    command.downgrade(alembic_config, CHUNKS_REVISION)

    assert tables(migrations_engine) == RUN_A_TABLES


def test_downgrading_question_usage_keeps_conversations(migrations_engine, alembic_config):
    command.upgrade(alembic_config, "head")

    command.downgrade(alembic_config, CONVERSATIONS_REVISION)

    assert tables(migrations_engine) == CONVERSATION_TABLES


def test_existing_sections_become_body(migrations_engine, alembic_config):
    command.upgrade(alembic_config, USAGE_REVISION)
    with migrations_engine.begin() as conn:
        conn.execute(text("INSERT INTO users (id, email, password_hash) VALUES (gen_random_uuid(), 'a@example.com', 'x')"))
        workspace_id = conn.scalar(text(
            "INSERT INTO workspaces (id, name, kind) VALUES (gen_random_uuid(), 'Personal', 'personal') RETURNING id"
        ))
        document_id = conn.scalar(text(
            "INSERT INTO documents (id, workspace_id, title, original_filename, storage_key, size_bytes, sha256, "
            "status) VALUES (gen_random_uuid(), :w, 't', 't.pdf', 'k', 1, repeat('a', 64), 'ready') RETURNING id"
        ), {"w": workspace_id})
        conn.execute(text(
            "INSERT INTO document_sections (id, document_id, position, title, level, start_page, end_page) "
            "VALUES (gen_random_uuid(), :d, 0, 'Old', 1, 1, 1)"
        ), {"d": document_id})

    command.upgrade(alembic_config, "head")

    with migrations_engine.connect() as conn:
        assert conn.scalar(text("SELECT kind FROM document_sections")) == "body"


def test_existing_answers_get_mode_question(migrations_engine, alembic_config):
    command.upgrade(alembic_config, SECTION_KIND_REVISION)
    with migrations_engine.begin() as conn:
        user_id = conn.scalar(text(
            "INSERT INTO users (id, email, password_hash) VALUES (gen_random_uuid(), 'a@example.com', 'x') RETURNING id"
        ))
        workspace_id = conn.scalar(text(
            "INSERT INTO workspaces (id, name, kind) VALUES (gen_random_uuid(), 'Personal', 'personal') RETURNING id"
        ))
        document_id = conn.scalar(text(
            "INSERT INTO documents (id, workspace_id, title, original_filename, storage_key, size_bytes, sha256, "
            "status) VALUES (gen_random_uuid(), :w, 't', 't.pdf', 'k', 1, repeat('a', 64), 'ready') RETURNING id"
        ), {"w": workspace_id})
        conversation_id = conn.scalar(text(
            "INSERT INTO conversations (id, document_id, user_id, title) VALUES (gen_random_uuid(), :d, :u, 'c') "
            "RETURNING id"
        ), {"d": document_id, "u": user_id})
        conn.execute(text(
            "INSERT INTO messages (id, conversation_id, role, content) VALUES (gen_random_uuid(), :c, 'user', 'Q?')"
        ), {"c": conversation_id})
        conn.execute(text(
            "INSERT INTO messages (id, conversation_id, role, content, outcome, citations) "
            "VALUES (gen_random_uuid(), :c, 'assistant', 'A [S1].', 'answered', '[]')"
        ), {"c": conversation_id})

    command.upgrade(alembic_config, "head")

    with migrations_engine.connect() as conn:
        rows = dict(conn.execute(text("SELECT role, mode FROM messages")).all())
    assert rows == {"user": None, "assistant": "question"}


def test_existing_documents_are_not_marked_as_fake_embedded(migrations_engine, alembic_config):
    """The fake embeddings mark as it was added (later replaced by embedding_model)."""
    command.upgrade(alembic_config, MESSAGE_MODE_REVISION)
    with migrations_engine.begin() as conn:
        workspace_id = conn.scalar(text(
            "INSERT INTO workspaces (id, name, kind) VALUES (gen_random_uuid(), 'Personal', 'personal') RETURNING id"
        ))
        conn.execute(text(
            "INSERT INTO documents (id, workspace_id, title, original_filename, storage_key, size_bytes, sha256, "
            "status) VALUES (gen_random_uuid(), :w, 't', 't.pdf', 'k', 1, repeat('a', 64), 'ready')"
        ), {"w": workspace_id})

    command.upgrade(alembic_config, FAKE_AI_MARK_REVISION)
    with migrations_engine.connect() as conn:
        assert conn.scalar(text("SELECT embedded_with_fake_ai FROM documents")) is False

    command.downgrade(alembic_config, MESSAGE_MODE_REVISION)
    with migrations_engine.connect() as conn:
        assert conn.scalar(text("SELECT count(*) FROM documents")) == 1  # the document stays


def test_documents_already_processing_get_the_first_stage(migrations_engine, alembic_config):
    command.upgrade(alembic_config, FAKE_AI_MARK_REVISION)
    with migrations_engine.begin() as conn:
        workspace_id = conn.scalar(text(
            "INSERT INTO workspaces (id, name, kind) VALUES (gen_random_uuid(), 'Personal', 'personal') RETURNING id"
        ))
        for n, status in enumerate(["processing", "ready", "failed"]):
            conn.execute(text(
                "INSERT INTO documents (id, workspace_id, title, original_filename, storage_key, size_bytes, sha256, "
                "status) VALUES (gen_random_uuid(), :w, :status, 't.pdf', :key, 1, repeat(:hex, 64), :status)"
            ), {"w": workspace_id, "status": status, "key": f"k{n}", "hex": "abc"[n]})

    command.upgrade(alembic_config, "head")
    with migrations_engine.connect() as conn:
        stages = dict(conn.execute(text("SELECT status, stage FROM documents")).all())
    assert stages == {"processing": "extracting", "ready": None, "failed": None}

    command.downgrade(alembic_config, FAKE_AI_MARK_REVISION)
    with migrations_engine.connect() as conn:
        assert conn.scalar(text("SELECT count(*) FROM documents")) == 3  # the documents stay


def test_the_fake_mark_becomes_the_recorded_embedding_model(migrations_engine, alembic_config):
    command.upgrade(alembic_config, STAGE_REVISION)
    with migrations_engine.begin() as conn:
        workspace_id = conn.scalar(text(
            "INSERT INTO workspaces (id, name, kind) VALUES (gen_random_uuid(), 'Personal', 'personal') RETURNING id"
        ))
        ids = {}
        for n, (name, fake) in enumerate([("fake", True), ("embedded", False), ("empty", False)]):
            ids[name] = conn.scalar(text(
                "INSERT INTO documents (id, workspace_id, title, original_filename, storage_key, size_bytes, sha256, "
                "status, embedded_with_fake_ai) VALUES (gen_random_uuid(), :w, :t, 't.pdf', :k, 1, repeat(:h, 64), "
                "'ready', :fake) RETURNING id"
            ), {"w": workspace_id, "t": name, "k": f"k{n}", "h": "abc"[n], "fake": fake})
        for name in ("fake", "embedded"):
            section = conn.scalar(text(
                "INSERT INTO document_sections (id, document_id, position, title, level, start_page, end_page) "
                "VALUES (gen_random_uuid(), :d, 0, 'S', 1, 1, 1) RETURNING id"
            ), {"d": ids[name]})
            conn.execute(text(
                "INSERT INTO document_chunks (id, document_id, section_id, position, page_start, page_end, content, embedding) "
                "VALUES (gen_random_uuid(), :d, :s, 0, 1, 1, 'text', :e)"
            ), {"d": ids[name], "s": section, "e": "[" + ",".join(["0.1"] * 2048) + "]"})

    command.upgrade(alembic_config, "head")
    with migrations_engine.connect() as conn:
        models = dict(conn.execute(text("SELECT title, embedding_model FROM documents")).all())
        columns = {c["name"] for c in inspect(conn).get_columns("documents")}
    # Which real model embedded the others was never recorded: they never match one
    assert models == {"fake": "local-fake", "embedded": "unrecorded", "empty": None}
    assert "embedded_with_fake_ai" not in columns

    command.downgrade(alembic_config, STAGE_REVISION)
    with migrations_engine.connect() as conn:
        marks = dict(conn.execute(text("SELECT title, embedded_with_fake_ai FROM documents")).all())
    assert marks == {"fake": True, "embedded": False, "empty": False}


def test_overview_answers_become_section_answers_on_downgrade(migrations_engine, alembic_config):
    command.upgrade(alembic_config, "head")
    with migrations_engine.begin() as conn:
        user_id = conn.scalar(text(
            "INSERT INTO users (id, email, password_hash) VALUES (gen_random_uuid(), 'a@example.com', 'x') RETURNING id"
        ))
        workspace_id = conn.scalar(text(
            "INSERT INTO workspaces (id, name, kind) VALUES (gen_random_uuid(), 'Personal', 'personal') RETURNING id"
        ))
        document_id = conn.scalar(text(
            "INSERT INTO documents (id, workspace_id, title, original_filename, storage_key, size_bytes, sha256, status) "
            "VALUES (gen_random_uuid(), :w, 't', 't.pdf', 'k', 1, repeat('a', 64), 'ready') RETURNING id"
        ), {"w": workspace_id})
        conn.execute(text(
            "INSERT INTO document_overviews (document_id, status, points, sections, questions) "
            "VALUES (:d, 'ready', '[]', '[]', '[]')"
        ), {"d": document_id})
        conversation_id = conn.scalar(text(
            "INSERT INTO conversations (id, document_id, user_id, title) VALUES (gen_random_uuid(), :d, :u, 't') RETURNING id"
        ), {"d": document_id, "u": user_id})
        conn.execute(text(
            "INSERT INTO messages (id, conversation_id, role, content, outcome, citations, mode, closest_sections) "
            "VALUES (gen_random_uuid(), :c, 'assistant', 'a', 'answered', '[]', 'overview', NULL)"
        ), {"c": conversation_id})

    command.downgrade(alembic_config, EMBEDDING_MODEL_REVISION)

    with migrations_engine.connect() as conn:
        assert conn.scalar(text("SELECT mode FROM messages")) == "section"
        columns = {c["name"] for c in inspect(conn).get_columns("messages")}
    assert "closest_sections" not in columns
    assert "document_overviews" not in tables(migrations_engine)


def test_worked_answers_become_question_answers_on_downgrade(migrations_engine, alembic_config):
    command.upgrade(alembic_config, "head")
    with migrations_engine.begin() as conn:
        user_id = conn.scalar(text(
            "INSERT INTO users (id, email, password_hash) VALUES (gen_random_uuid(), 'a@example.com', 'x') RETURNING id"
        ))
        workspace_id = conn.scalar(text(
            "INSERT INTO workspaces (id, name, kind) VALUES (gen_random_uuid(), 'Personal', 'personal') RETURNING id"
        ))
        document_id = conn.scalar(text(
            "INSERT INTO documents (id, workspace_id, title, original_filename, storage_key, size_bytes, sha256, status) "
            "VALUES (gen_random_uuid(), :w, 't', 't.pdf', 'k', 1, repeat('a', 64), 'ready') RETURNING id"
        ), {"w": workspace_id})
        conversation_id = conn.scalar(text(
            "INSERT INTO conversations (id, document_id, user_id, title) VALUES (gen_random_uuid(), :d, :u, 't') RETURNING id"
        ), {"d": document_id, "u": user_id})
        conn.execute(text(
            "INSERT INTO messages (id, conversation_id, role, content, outcome, citations, mode) "
            "VALUES (gen_random_uuid(), :c, 'assistant', 'a', 'answered', '[]', 'worked')"
        ), {"c": conversation_id})

    command.downgrade(alembic_config, OVERVIEW_REVISION)

    with migrations_engine.connect() as conn:
        assert conn.scalar(text("SELECT mode FROM messages")) == "question"
        with pytest.raises(Exception, match="ck_messages_mode_matches_role"):
            conn.execute(text("UPDATE messages SET mode = 'worked'"))


def add_user(conn, email: str) -> None:
    conn.execute(text("INSERT INTO users (id, email, password_hash) VALUES (gen_random_uuid(), :e, 'x')"), {"e": email})


def test_emails_are_unique_ignoring_case(migrations_engine, alembic_config):
    command.upgrade(alembic_config, "head")
    with migrations_engine.begin() as conn:
        add_user(conn, "alice@example.com")

    with pytest.raises(Exception, match="ix_users_email"), migrations_engine.begin() as conn:
        add_user(conn, "Alice@Example.COM")


def test_the_email_index_migration_stops_on_accounts_differing_only_in_case(migrations_engine, alembic_config):
    command.upgrade(alembic_config, WORKED_REVISION)
    with migrations_engine.begin() as conn:
        add_user(conn, "alice@example.com")
        add_user(conn, "Alice@example.com")  # allowed by the old index
        add_user(conn, "bob@example.com")

    with pytest.raises(RuntimeError, match="1 email address") as raised:
        command.upgrade(alembic_config, "head")
    assert "alice" not in str(raised.value).lower()  # never an address in the deploy log

    with migrations_engine.connect() as conn:  # nothing changed
        assert conn.scalar(text("SELECT version_num FROM alembic_version")) == WORKED_REVISION
        assert conn.scalar(text("SELECT indexdef FROM pg_indexes WHERE indexname = 'ix_users_email'")).endswith("(email)")
        assert conn.scalar(text("SELECT count(*) FROM users")) == 3


def test_the_email_index_downgrade_goes_back_to_exact_case(migrations_engine, alembic_config):
    command.upgrade(alembic_config, "head")
    with migrations_engine.begin() as conn:
        add_user(conn, "alice@example.com")

    command.downgrade(alembic_config, WORKED_REVISION)

    with migrations_engine.begin() as conn:
        add_user(conn, "Alice@example.com")  # differs in case: allowed again
    with pytest.raises(Exception, match="ix_users_email"), migrations_engine.begin() as conn:
        add_user(conn, "alice@example.com")
