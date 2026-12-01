"""make the unique email index ignore case

Revision ID: a7c4e1f9d2b3
Revises: d4e8a2c6f9b1
Create Date: 2026-12-01 12:00:00.000000

"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op


# revision identifiers, used by Alembic.
revision: str = 'a7c4e1f9d2b3'
down_revision: Union[str, Sequence[str], None] = 'd4e8a2c6f9b1'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

# Emails used by more than one account once capitals are ignored
CASE_CONFLICTS = sa.text(
    "SELECT count(*) FROM (SELECT 1 FROM users GROUP BY lower(email) HAVING count(*) > 1) AS conflicts"
)


def upgrade() -> None:
    """Upgrade schema."""
    # Stop, changing nothing, if existing accounts would break the new index.
    # Only the count is shown, so no email address reaches the deploy log
    conflicts = op.get_bind().scalar(CASE_CONFLICTS)
    if conflicts:
        raise RuntimeError(
            f"{conflicts} email address(es) belong to more than one account when capitals are ignored. "
            "Merge or remove those accounts, then run this migration again."
        )
    op.drop_index('ix_users_email', table_name='users')
    op.create_index('ix_users_email', 'users', [sa.text('lower(email)')], unique=True)


def downgrade() -> None:
    """Downgrade schema."""
    # Always safe: emails unique ignoring case are unique as written
    op.drop_index('ix_users_email', table_name='users')
    op.create_index('ix_users_email', 'users', ['email'], unique=True)
