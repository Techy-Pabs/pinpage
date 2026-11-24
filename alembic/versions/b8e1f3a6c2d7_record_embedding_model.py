"""record the embedding model on documents

Replaces embedded_with_fake_ai with embedding_model: the id of whatever
embedded the document's chunks ("local-fake" for the local fake AI).

Revision ID: b8e1f3a6c2d7
Revises: 9d4f6b2a8c13
Create Date: 2026-11-24 12:00:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = 'b8e1f3a6c2d7'
down_revision: Union[str, Sequence[str], None] = '9d4f6b2a8c13'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    op.add_column('documents', sa.Column('embedding_model', sa.String(length=120), nullable=True))
    op.execute("UPDATE documents SET embedding_model = 'local-fake' WHERE embedded_with_fake_ai")
    # Which model embedded the rest was never recorded: "unrecorded" never
    # matches a real model, so they are all embedded again when retried
    op.execute(
        "UPDATE documents SET embedding_model = 'unrecorded' WHERE NOT embedded_with_fake_ai AND EXISTS "
        "(SELECT 1 FROM document_chunks c WHERE c.document_id = documents.id AND c.embedding IS NOT NULL)"
    )
    op.drop_column('documents', 'embedded_with_fake_ai')


def downgrade() -> None:
    """Downgrade schema."""
    op.add_column(
        'documents',
        sa.Column('embedded_with_fake_ai', sa.Boolean(), server_default=sa.false(), nullable=False),
    )
    op.execute("UPDATE documents SET embedded_with_fake_ai = true WHERE embedding_model = 'local-fake'")
    op.drop_column('documents', 'embedding_model')
