"""add the worked answer mode

Revision ID: d4e8a2c6f9b1
Revises: c3d9e5f1a7b4
Create Date: 2026-11-30 12:00:00.000000

"""
from typing import Sequence, Union

from alembic import op


# revision identifiers, used by Alembic.
revision: str = 'd4e8a2c6f9b1'
down_revision: Union[str, Sequence[str], None] = 'c3d9e5f1a7b4'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

MODES_BEFORE = "('question', 'page', 'section', 'overview')"
MODES_AFTER = "('question', 'page', 'section', 'overview', 'worked')"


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
    _mode_check(MODES_AFTER)


def downgrade() -> None:
    """Downgrade schema."""
    # A worked-out answer was answered by retrieval: it becomes a question answer
    op.execute("UPDATE messages SET mode = 'question' WHERE mode = 'worked'")
    _mode_check(MODES_BEFORE)
