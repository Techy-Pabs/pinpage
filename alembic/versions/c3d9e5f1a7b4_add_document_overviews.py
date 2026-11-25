"""add document overviews, the overview answer mode and closest sections

Revision ID: c3d9e5f1a7b4
Revises: b8e1f3a6c2d7
Create Date: 2026-11-25 12:00:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql


# revision identifiers, used by Alembic.
revision: str = 'c3d9e5f1a7b4'
down_revision: Union[str, Sequence[str], None] = 'b8e1f3a6c2d7'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

MODES_BEFORE = "('question', 'page', 'section')"
MODES_AFTER = "('question', 'page', 'section', 'overview')"


def _mode_check(modes: str) -> None:
    op.drop_constraint(op.f('ck_messages_mode_matches_role'), 'messages', type_='check')
    op.create_check_constraint(
        op.f('ck_messages_mode_matches_role'),
        'messages',
        "(role = 'user' AND mode IS NULL AND retrieval_query IS NULL) OR "
        f"(role = 'assistant' AND mode IS NOT NULL AND mode IN {modes})",
    )


def upgrade() -> None:
    """Upgrade schema."""
    # Existing documents get no overview row: the API reports it as missing,
    # and POST /documents/{id}/overview/retry writes one
    op.create_table(
        'document_overviews',
        sa.Column('document_id', sa.Uuid(), nullable=False),
        sa.Column('status', sa.String(length=20), nullable=False),
        sa.Column('points', postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column('sections', postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column('questions', postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column('error_code', sa.String(length=50), nullable=True),
        sa.Column('chat_model', sa.String(length=200), nullable=True),
        sa.Column('embedding_model', sa.String(length=120), nullable=True),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.CheckConstraint("status IN ('writing', 'ready', 'unavailable')", name=op.f('ck_document_overviews_status_valid')),
        sa.ForeignKeyConstraint(
            ['document_id'], ['documents.id'],
            name=op.f('fk_document_overviews_document_id_documents'), ondelete='CASCADE',
        ),
        sa.PrimaryKeyConstraint('document_id', name=op.f('pk_document_overviews')),
    )
    op.add_column('messages', sa.Column('closest_sections', postgresql.JSONB(astext_type=sa.Text()), nullable=True))
    _mode_check(MODES_AFTER)


def downgrade() -> None:
    """Downgrade schema."""
    # Overview answers become section answers, the closest mode before
    op.execute("UPDATE messages SET mode = 'section' WHERE mode = 'overview'")
    _mode_check(MODES_BEFORE)
    op.drop_column('messages', 'closest_sections')
    op.drop_table('document_overviews')
