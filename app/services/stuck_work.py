"""Background work that was cut off (the server restarted, was deployed, or
went to sleep mid task) leaves its document processing, or its overview
writing, forever. This marks such rows so they can be retried.

It runs when the app starts and whenever documents are listed: a start soon
after the work was cut off finds it too recent to judge, and while someone
watches the library the app may not start again.

Work still running must never be marked. It sets its row's updated_at as it
goes (each stage, embedding batch and overview reply), and nothing between
two of those takes as long as PROCESSING_TIMEOUT_MINUTES.
"""

import logging

from sqlalchemy.orm import sessionmaker

from app.core.config import settings
from app.services.overview import mark_stuck_overviews
from app.services.processing import mark_stuck_documents

logger = logging.getLogger(__name__)


def mark_stuck_work(session_factory: sessionmaker) -> None:
    """Marks documents and overviews stuck past the timeout as interrupted.
    Never raises: it is housekeeping, and the caller carries on without it."""
    try:
        mark_stuck_documents(session_factory, settings.processing_timeout_minutes)
        mark_stuck_overviews(session_factory, settings.processing_timeout_minutes)
    except Exception as error:
        logger.error("Check for stuck documents failed (%s)", type(error).__name__)
