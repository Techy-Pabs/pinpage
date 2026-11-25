from fastapi import APIRouter, BackgroundTasks, Depends, status
from sqlalchemy import select
from sqlalchemy.orm import Session, sessionmaker

from app.core.errors import ApiError
from app.dependencies import get_ai, get_db, get_session_factory
from app.models import Document, DocumentOverview
from app.models.document import STATUS_READY
from app.models.overview import OVERVIEW_READY, OVERVIEW_UNAVAILABLE, OVERVIEW_WRITING
from app.routers.conversations import embedding_model_changed
from app.routers.documents import visible_document
from app.schemas.overview import OverviewResponse
from app.services.ai import AIClient
from app.services.overview import start_overview, write_overview
from app.services.processing import is_stale

router = APIRouter(prefix="/documents", tags=["documents"])


def overview_retry_not_allowed() -> ApiError:
    return ApiError(
        status.HTTP_409_CONFLICT,
        "overview_retry_not_allowed",
        "Only an overview that is unavailable or missing, of a ready document, can be written again.",
    )


def describe(document: Document, overview: DocumentOverview | None) -> OverviewResponse:
    if document.status != STATUS_READY:
        return OverviewResponse(status="pending")
    if overview is None:
        return OverviewResponse(status="missing")
    if overview.status != OVERVIEW_READY:
        return OverviewResponse(status=overview.status, error_code=overview.error_code)
    return OverviewResponse(
        status="ready", points=overview.points, sections=overview.sections, questions=overview.questions,
    )


@router.get("/{document_id}/overview", response_model=OverviewResponse, summary="The document's overview")
def get_overview(document: Document = Depends(visible_document), db: Session = Depends(get_db)):
    """The document's main points and a line per top-level section, each
    with citations like an answer's, and questions it can answer. Written
    once, after the document is ready; until then status is pending, then
    writing. unavailable (with error_code) and missing can be retried."""
    return describe(document, db.get(DocumentOverview, document.id))


@router.post(
    "/{document_id}/overview/retry",
    response_model=OverviewResponse,
    status_code=status.HTTP_202_ACCEPTED,
    summary="Write the overview again",
)
def retry_overview(
    background_tasks: BackgroundTasks,
    document: Document = Depends(visible_document),
    db: Session = Depends(get_db),
    ai: AIClient = Depends(get_ai),
    session_factory: sessionmaker = Depends(get_session_factory),
):
    """Writes the overview of a ready document again, when it is unavailable
    or missing: one chat request (more for a long document) and one
    embedding request. Its embeddings are read, never redone. 409
    embedding_model_changed if the document needs preparing again first;
    409 overview_retry_not_allowed otherwise. Answers 202 with status writing."""
    db.refresh(document, with_for_update=True)
    if document.status != STATUS_READY:
        raise overview_retry_not_allowed()
    if is_stale(document, ai):
        raise embedding_model_changed()  # its questions can't be checked against these vectors
    overview = db.scalar(select(DocumentOverview).where(DocumentOverview.document_id == document.id).with_for_update())
    if overview is not None and overview.status not in (OVERVIEW_UNAVAILABLE,):
        raise overview_retry_not_allowed()
    start_overview(db, document)
    db.commit()

    background_tasks.add_task(write_overview, document.id, ai, session_factory)
    return OverviewResponse(status=OVERVIEW_WRITING)
