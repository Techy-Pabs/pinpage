import uuid
from datetime import datetime

from sqlalchemy import Boolean, DateTime, Index, String, Uuid, false, func
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class User(Base):
    __tablename__ = "users"

    # A UUID, so ids can't be guessed by counting
    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    # Stored in lower case; unique ignoring case (ix_users_email, below)
    email: Mapped[str] = mapped_column(String(255))
    password_hash: Mapped[str] = mapped_column(String(255))
    # Everyone starts as a normal user; admins are made with python -m app.cli.users
    is_admin: Mapped[bool] = mapped_column(Boolean, default=False, server_default=false())
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )


# Unique on lower(email), so no path can store two accounts that differ only
# in capitals. Lookups compare lower(email) too, so they use this index
Index("ix_users_email", func.lower(User.email), unique=True)
