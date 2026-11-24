import uuid
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict


class DocumentResponse(BaseModel):
    # Only these fields are ever sent back: never storage_key, sha256 or
    # workspace ids, even though the Document model has them
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    title: str
    original_filename: str
    size_bytes: int
    page_count: int | None
    status: str
    # What a processing document is doing now; null in any other status
    stage: Literal["extracting", "finding_sections", "embedding"] | None
    error_code: str | None
    error_message: str | None
    created_at: datetime
    processed_at: datetime | None
    # Ready, but embedded by another embedding model (or the local test AI):
    # retry it (POST /documents/{id}/retry) before asking questions about it
    needs_reembedding: bool = False


class PageResponse(BaseModel):
    page_number: int  # starts at 1
    page_count: int  # pages in the whole document, for moving between pages
    text: str
    char_count: int


class FileLinkResponse(BaseModel):
    url: str  # a signed link to the original PDF; anyone holding it can open it until it expires
    expires_in: int  # seconds


class SectionResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    number: str | None  # "4.2", "Section 4"; empty for a heading without one
    title: str
    level: int  # 1 is the top level
    start_page: int
    end_page: int
    kind: str  # body, or front_matter for the pages before the first section
