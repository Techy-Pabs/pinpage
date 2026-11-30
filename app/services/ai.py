"""The only module that talks to an AI provider. Adapted from ShopAssist.

One interface, two versions, like storage:
- OpenRouterAI talks to OpenRouter through the openai client.
- FakeAI returns fixed embeddings and replies, for tests.

Callers only ever see AIServiceError, whose messages are written by us:
never a provider's error text, a key or the text that was sent.

Every request is paced (at most AI_REQUESTS_PER_MINUTE across the whole
process) and gets at most 2 attempts in total, so a busy free model can't
use up the daily allowance on retries.

Inside answer_deadline (one per answer), every request also shares the
answer's deadline: its timeout shrinks to the time left, and none is sent
once the time is up.
"""

import hashlib
import logging
import re
import threading
import time
from abc import ABC, abstractmethod
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from functools import lru_cache
from typing import Literal, TypeVar

import openai
from openai import OpenAI
from pydantic import SecretStr

from app.core.config import Settings, settings

logger = logging.getLogger(__name__)

# A message in a conversation: {"role": "user" | "assistant", "content": "..."}
ChatMessage = dict[str, str]

# "document": text being stored. "query": a question being asked.
EmbeddingMode = Literal["document", "query"]

MAX_ATTEMPTS = 2

# Safety classifier models answer with a label such as "User Safety: safe"
# instead of a reply. A router can pick one by mistake.
_CLASSIFIER_LABEL = re.compile(
    r"^\W*(?:(?:user|response|prompt|content)\s+)?safety\s*:\W*(?:safe|unsafe)\b|^\W*(?:safe|unsafe)\W*$",
    re.IGNORECASE,
)

# nemotron-3-embed-1b was trained with these prefixes (see its model card).
# Through an OpenAI-compatible endpoint they must be added to the text.
# Text written before each input, by embedding model. A model not listed
# gets none. Nemotron 3 Embed's card says to write "query: " and "passage: "
# into the text of /v1/embeddings requests. Nemotron 3.5 Embed's card applies
# them through a chat template or an input_type field instead, which
# OpenRouter's /embeddings can't send; measured both ways (quality/RESULTS.md,
# 2026-11-24), no prefix ranked the same and separated answerable from
# unanswerable questions better, so it gets none.
TEXT_PREFIXES: dict[EmbeddingMode, str] = {"query": "query: ", "document": "passage: "}
NO_PREFIXES: dict[EmbeddingMode, str] = {"query": "", "document": ""}
EMBEDDING_PREFIXES: dict[str, dict[EmbeddingMode, str]] = {
    "nvidia/nemotron-3-embed-1b:free": TEXT_PREFIXES,
    "nvidia/nemotron-3.5-embed-1b:free": NO_PREFIXES,
}

# The embedding id of the fake AIs: their vectors mean nothing to a real model
FAKE_EMBEDDING_ID = "local-fake"


def embedding_prefixes(model: str, choice: str = "auto") -> dict[EmbeddingMode, str]:
    """The prefixes for this model: the table's (auto), query:/passage: in the
    text (text), or none (none). AI_EMBEDDING_PREFIX picks; auto is normal."""
    if choice == "text":
        return TEXT_PREFIXES
    if choice == "none":
        return NO_PREFIXES
    return EMBEDDING_PREFIXES.get(model, NO_PREFIXES)


def embedding_id(model: str, prefixes: dict[EmbeddingMode, str]) -> str:
    """What made a vector: the model, and the prefixes if any. Vectors with
    different ids can't be compared, so documents record it."""
    if not any(prefixes.values()):
        return model
    return f"{model} [{prefixes['query'].strip()}/{prefixes['document'].strip()}]"

T = TypeVar("T")

# A model OpenRouter no longer serves (410 Gone) or never knew (404)
RETIRED_STATUSES = (404, 410)


# finish_reason when the reply hit max_tokens before the model finished
FINISH_LENGTH = "length"


@dataclass
class ChatReply:
    """The chat model's reply and why it stopped. finish_reason "length" means
    max_tokens ran out, so the text may end mid sentence (or be empty: a
    reasoning model can spend the whole allowance thinking)."""

    text: str
    finish_reason: str | None = "stop"
    # Which model answered, and the tokens it used (reasoning is part of
    # completion_tokens); None when the provider doesn't say
    model: str | None = None
    completion_tokens: int | None = None
    reasoning_tokens: int | None = None

    @property
    def truncated(self) -> bool:
        return self.finish_reason == FINISH_LENGTH


def looks_like_classifier_label(reply: str) -> bool:
    """True for a safety classifier's verdict ("User Safety: safe"), not a reply."""
    return bool(_CLASSIFIER_LABEL.search(reply.strip()))


class AIServiceError(Exception):
    """The AI couldn't produce a result (timeout, rate limit, provider error,
    empty result). The message is ours and safe to log.

    retryable=False for problems a second attempt can't fix, such as a
    missing key or an embedding of the wrong size.
    """

    def __init__(self, message: str, retryable: bool = True):
        super().__init__(message)
        self.retryable = retryable


class DailyLimitReached(AIServiceError):
    """OpenRouter's free daily allowance is used up (HTTP 429 with a per day
    message). Nothing helps until tomorrow, so it is never retried."""

    def __init__(self):
        super().__init__("daily limit reached", retryable=False)


# OpenRouter's daily limit message, e.g. "Rate limit exceeded: free-models-per-day"
_PER_DAY = re.compile(r"per[-_ ]?day", re.IGNORECASE)


def _is_daily_limit(error: "openai.APIStatusError") -> bool:
    """Read only to tell the daily limit from the per minute one; the text
    itself is never logged."""
    if error.status_code != 429:
        return False
    return bool(_PER_DAY.search(f"{error.message} {error.body}"))


class AnswerTimeUp(AIServiceError):
    """The answer's deadline (ANSWER_TIME_LIMIT_SECONDS) has passed, so no
    further request is sent. Never retried."""

    def __init__(self):
        super().__init__("answer time limit reached", retryable=False)


class Deadline:
    """A point in time by which the whole answer must be finished."""

    def __init__(self, seconds: float, clock: Callable[[], float] = time.monotonic):
        self._clock = clock
        self._ends_at = clock() + seconds

    def remaining(self) -> float:
        return self._ends_at - self._clock()


# The deadline of the answer being worked on in this thread, if any
_deadline: ContextVar[Deadline | None] = ContextVar("answer_deadline", default=None)


@contextmanager
def answer_deadline(seconds: float, clock: Callable[[], float] = time.monotonic) -> Iterator[Deadline]:
    """Every AI request made inside this block shares one deadline: each
    one's timeout is the smaller of its usual timeout and the time left,
    and once no time is left, requests raise AnswerTimeUp."""
    deadline = Deadline(seconds, clock)
    token = _deadline.set(deadline)
    try:
        yield deadline
    finally:
        _deadline.reset(token)


def time_left() -> float | None:
    """Seconds left before the current answer's deadline; None outside one."""
    deadline = _deadline.get()
    return None if deadline is None else deadline.remaining()


# A longer timeout for the requests made inside longer_timeout(): the
# overview reads a whole document in one request
_longer: ContextVar[float | None] = ContextVar("pinpage_longer_timeout", default=None)


@contextmanager
def longer_timeout(seconds: float):
    """Requests made inside get this timeout instead of the usual one."""
    token = _longer.set(seconds)
    try:
        yield
    finally:
        _longer.reset(token)


def request_timeout(usual: float) -> float:
    """The timeout for the next AI request: usual (or longer_timeout's), or
    less if the answer's deadline is closer. Raises AnswerTimeUp when no
    time is left."""
    usual = _longer.get() or usual
    deadline = _deadline.get()
    if deadline is None:
        return usual
    left = deadline.remaining()
    if left <= 0:
        logger.warning("AI request not sent: the answer time limit has passed")
        raise AnswerTimeUp()
    return min(usual, left)


class RequestPacer:
    """Spaces requests out to at most per_minute a minute, across threads.

    Each caller reserves the next free slot under a lock, then sleeps
    outside it until its slot comes.
    """

    def __init__(
        self,
        per_minute: int,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
    ):
        self.interval = 60.0 / per_minute
        self._clock = clock
        self._sleep = sleep
        self._next_slot = float("-inf")
        self._lock = threading.Lock()

    def wait(self) -> None:
        with self._lock:
            now = self._clock()
            slot = max(now, self._next_slot)
            self._next_slot = slot + self.interval
        if slot > now:
            self._sleep(slot - now)


class AIClient(ABC):
    # True for FakeAI: its embeddings mean nothing to the real model
    is_fake = False
    # Recorded on each document it embeds (documents.embedding_model); a
    # document is only searched with query vectors of the same id
    embedding_id = "unknown"

    @abstractmethod
    def generate(
        self, system_prompt: str, history: list[ChatMessage], max_tokens: int | None = None,
        reasoning_effort: str | None = None,
    ) -> ChatReply:
        """The chat model's reply, possibly cut off at max_tokens (the
        AI_MAX_TOKENS setting when None). reasoning_effort: OpenRouter's
        reasoning effort ("medium", ...); None or "" leaves the model's
        default. Raises AIServiceError."""

    def generate_reply(self, system_prompt: str, history: list[ChatMessage], max_tokens: int | None = None) -> str:
        """The reply's text, for callers that can't use part of a reply: one
        cut off at max_tokens is an error."""
        reply = self.generate(system_prompt, history, max_tokens)
        if reply.truncated:
            raise AIServiceError("reply cut off at the output limit", retryable=False)
        return reply.text

    @abstractmethod
    def embed_batch(self, texts: list[str], mode: EmbeddingMode) -> list[list[float]]:
        """One embedding per text, in order, in one request. Raises AIServiceError."""


class OpenRouterAI(AIClient):
    def __init__(
        self,
        *,
        api_key: SecretStr | None,
        base_url: str,
        chat_models: list[str],
        embedding_model: str,
        dimensions: int,
        timeout_seconds: float,
        max_tokens: int,
        pacer: RequestPacer,
        embedding_prefix: str = "auto",
    ):
        self._api_key = api_key
        self._base_url = base_url
        self.chat_models = chat_models
        self.embedding_model = embedding_model
        self.prefixes = embedding_prefixes(embedding_model, embedding_prefix)
        self.embedding_id = embedding_id(embedding_model, self.prefixes)
        self.dimensions = dimensions
        self._timeout_seconds = timeout_seconds
        self._max_tokens = max_tokens
        self.pacer = pacer
        self._client: OpenAI | None = None
        self._client_lock = threading.Lock()

    @classmethod
    def from_settings(cls, config: Settings) -> "OpenRouterAI":
        return cls(
            api_key=config.openrouter_api_key,
            base_url=config.ai_base_url,
            chat_models=config.ai_chat_models,
            embedding_model=config.ai_embedding_model,
            dimensions=config.embedding_dimensions,
            timeout_seconds=config.ai_timeout_seconds,
            max_tokens=config.ai_max_tokens,
            pacer=RequestPacer(config.ai_requests_per_minute),
            embedding_prefix=config.ai_embedding_prefix,
        )

    def __repr__(self) -> str:
        # Never shows the key
        return f"OpenRouterAI(chat_models={self.chat_models!r}, embedding_model={self.embedding_model!r})"

    @property
    def client(self) -> OpenAI:
        """Created on first use, so the app starts without contacting OpenRouter."""
        if self._client is None:
            with self._client_lock:
                if self._client is None:
                    self._client = OpenAI(
                        base_url=self._base_url,
                        api_key=self._api_key.get_secret_value(),
                        timeout=self._timeout_seconds,
                        # Our own attempts (2 at most) replace the client's
                        # retries, which would multiply waits and requests
                        max_retries=0,
                    )
        return self._client

    def _attempts(self, operation: str, request: Callable[[], T]) -> T:
        """Runs one request, paced, with at most MAX_ATTEMPTS attempts."""
        if self._api_key is None:
            logger.error("OPENROUTER_API_KEY is not set")
            raise AIServiceError("OPENROUTER_API_KEY is not set", retryable=False)
        for attempt in range(1, MAX_ATTEMPTS + 1):
            self.pacer.wait()
            try:
                return request()
            except AIServiceError as error:
                if not error.retryable or attempt == MAX_ATTEMPTS:
                    raise
                logger.info("AI %s attempt %d failed (%s); trying once more", operation, attempt, error)
        raise AssertionError("unreachable")

    def _call(self, operation: str, send: Callable[[], T], models: list[str]) -> T:
        """Sends one request, turning every openai error into AIServiceError."""
        try:
            return send()
        except openai.APIStatusError as error:
            if _is_daily_limit(error):
                logger.warning("AI %s: provider returned HTTP 429 (daily limit)", operation)
                raise DailyLimitReached() from None
            if error.status_code in RETIRED_STATUSES:
                # Not a passing failure: the model is gone, and only a new setting fixes it
                setting = "AI_EMBEDDING_MODEL" if operation == "embedding" else "AI_CHAT_MODEL / AI_CHAT_FALLBACK_MODELS"
                logger.error(
                    "AI %s: model %s is retired or unknown at the provider (HTTP %s). Set %s to an available model",
                    operation, ", ".join(models), error.status_code, setting,
                )
                raise AIServiceError(f"model retired (HTTP {error.status_code})", retryable=False) from None
            # The status code and OpenRouter's reason fields, never the
            # message text: the error body could echo the request
            logger.warning("AI %s: provider returned HTTP %s%s", operation, error.status_code, reported_reason(error.body))
            raise AIServiceError(f"provider returned HTTP {error.status_code}") from None
        except openai.OpenAIError as error:
            # Timeouts, connection failures, etc.
            logger.warning("AI %s: request failed (%s)", operation, type(error).__name__)
            raise AIServiceError(f"request failed ({type(error).__name__})") from None

    # --- Chat ------------------------------------------------------------------------

    def _reply_once(
        self, system_prompt: str, history: list[ChatMessage], max_tokens: int, models: list[str],
        reasoning_effort: str | None = None,
    ) -> ChatReply:
        timeout = request_timeout(self._timeout_seconds)
        extra_body: dict = {}
        if len(models) > 1:
            extra_body["models"] = models
        if reasoning_effort:
            # OpenRouter's reasoning setting; a model without effort levels ignores it
            extra_body["reasoning"] = {"effort": reasoning_effort}
        response = self._call("reply", lambda: self.client.chat.completions.create(
            model=models[0],
            messages=[{"role": "system", "content": system_prompt}, *history],
            max_tokens=max_tokens,
            timeout=timeout,
            # OpenRouter's fallback list: if the first model can't answer
            # (for example its provider is down), the next one is tried,
            # all within this one request
            **({"extra_body": extra_body} if extra_body else {}),
        ), models)
        if len(models) > 1 and not _same_model(response.model, models[0]):
            # OpenRouter doesn't say why the primary didn't answer, only who did
            logger.warning("AI primary chat model %s didn't answer; fallback model=%s did", models[0], response.model)
        choice = response.choices[0] if response.choices else None
        reply = (choice.message.content if choice else None) or ""
        finish_reason = getattr(choice, "finish_reason", None)
        completion, reasoning = _token_counts(response)
        # Counts only, never the text
        logger.info(
            "AI reply from model=%s: finish_reason=%s, %d characters, completion_tokens=%s%s (max_tokens=%d)",
            response.model, finish_reason, len(reply.strip()),
            "unknown" if completion is None else completion,
            "" if reasoning is None else f" (reasoning {reasoning})", max_tokens,
        )

        def result(text: str) -> ChatReply:
            return ChatReply(text, finish_reason, response.model, completion, reasoning)

        if finish_reason == FINISH_LENGTH:
            # Another attempt with the same limit would be cut off again;
            # the caller decides what part of the reply to keep
            logger.warning("AI reply was cut off at max_tokens=%d (model=%s)", max_tokens, response.model)
            if looks_like_classifier_label(reply):
                raise AIServiceError("classifier label instead of a reply")
            return result(reply.strip())
        if not reply.strip():
            logger.warning("AI reply was empty (model=%s)", response.model)
            raise AIServiceError("empty reply")
        if looks_like_classifier_label(reply):
            # Never show a classifier's verdict as if it were an answer
            logger.warning("AI reply was a safety classifier label (model=%s)", response.model)
            raise AIServiceError("classifier label instead of a reply")
        return result(reply.strip())

    def generate(
        self, system_prompt: str, history: list[ChatMessage], max_tokens: int | None = None,
        reasoning_effort: str | None = None,
    ) -> ChatReply:
        """Each attempt sends the primary model and its fallbacks in one
        request, as OpenRouter's fallback list: OpenRouter tries them in
        order. At most MAX_ATTEMPTS attempts, as for every request."""
        limit = max_tokens or self._max_tokens
        return self._attempts(
            "reply", lambda: self._reply_once(system_prompt, history, limit, self.chat_models, reasoning_effort)
        )

    # --- Embeddings --------------------------------------------------------------------

    def _embed_once(self, texts: list[str], mode: EmbeddingMode) -> list[list[float]]:
        prefix = self.prefixes[mode]
        timeout = request_timeout(self._timeout_seconds)
        response = self._call("embedding", lambda: self.client.embeddings.create(
            model=self.embedding_model,
            input=[prefix + text for text in texts],
            timeout=timeout,
        ), [self.embedding_model])
        # Results carry their position; sort so they line up with the texts
        vectors = [item.embedding for item in sorted(response.data or [], key=lambda d: d.index)]
        if len(vectors) != len(texts) or any(not v for v in vectors):
            logger.warning("AI embedding: got %d vectors for %d texts", len(vectors), len(texts))
            raise AIServiceError("missing embeddings")
        if any(len(v) != self.dimensions for v in vectors):
            logger.error("AI embedding size %d does not match EMBEDDING_DIMENSIONS=%d", len(vectors[0]), self.dimensions)
            raise AIServiceError("wrong embedding size", retryable=False)
        return vectors

    def embed_batch(self, texts: list[str], mode: EmbeddingMode) -> list[list[float]]:
        if not texts:
            return []
        vectors = self._attempts("embedding", lambda: self._embed_once(texts, mode))
        logger.info("Embedded %d texts (%s) with model=%s", len(texts), mode, self.embedding_model)
        return vectors


# A provider name from OpenRouter's error metadata, kept only if it looks
# like a name, so nothing else from the body can reach the logs
_PROVIDER_NAME = re.compile(r"^[A-Za-z0-9 ._()-]{1,40}$")


def reported_reason(body) -> str:
    """" (code 429, provider Chutes)" from OpenRouter's error body: its error
    code and the provider that failed, when it reports them. Never the
    message or any other text, which could echo the request."""
    error = body.get("error", body) if isinstance(body, dict) else None
    if not isinstance(error, dict):
        return ""
    parts = []
    code = error.get("code")
    if isinstance(code, int) or (isinstance(code, str) and code.isdigit()):
        parts.append(f"code {code}")
    metadata = error.get("metadata")
    provider = metadata.get("provider_name") if isinstance(metadata, dict) else None
    if isinstance(provider, str) and _PROVIDER_NAME.match(provider):
        parts.append(f"provider {provider}")
    return f" ({', '.join(parts)})" if parts else ""


def _same_model(answered: str | None, asked: str) -> bool:
    """True if the model that answered is the one asked for. OpenRouter may
    leave out the ":free" variant, so only the part before ":" counts."""
    return answered is None or answered.split(":")[0] == asked.split(":")[0]


def _token_counts(response) -> tuple[int | None, int | None]:
    """(completion_tokens, reasoning_tokens) from the response's usage, if any."""
    usage = getattr(response, "usage", None)
    completion = getattr(usage, "completion_tokens", None)
    reasoning = getattr(getattr(usage, "completion_tokens_details", None), "reasoning_tokens", None)
    return (completion if isinstance(completion, int) else None, reasoning if isinstance(reasoning, int) else None)


class FakeAI(AIClient):
    """For tests: fixed replies, and embeddings worked out from the words in
    each text, so similar texts get similar vectors. Records every call.

    fail_on = {"reply"} or {"embed"} makes those calls fail like an outage;
    fail_after_batches = n lets n embedding requests succeed first;
    vectors = {text: vector} fixes the embedding of chosen texts;
    replies = [...] answers the next chat requests in turn (an exception in
    the list is raised instead, and a ChatReply such as
    ChatReply("...", "length") stands for a reply cut off at max_tokens),
    then reply answers the rest;
    delay = seconds makes every request that slow, as a slow model would
    be: one that would run past the answer's deadline waits out the time
    left and then fails like a timeout. timeouts records each request's
    timeout.
    """

    is_fake = True
    embedding_id = FAKE_EMBEDDING_ID
    # Stands in for AI_TIMEOUT_SECONDS
    usual_timeout = 45.0

    def __init__(self, dimensions: int = 2048):
        self.dimensions = dimensions
        self.reply = "This is a fake AI reply."
        self.fail_on: set[str] = set()
        self.fail_after_batches: int | None = None
        self.reply_calls: list[dict] = []
        self.embed_calls: list[dict] = []
        self.vectors: dict[str, list[float]] = {}
        self.replies: list[str | ChatReply | Exception] = []
        self.delay = 0.0
        self.timeouts: list[float] = []

    def _wait(self) -> None:
        """The request's time, honouring the answer's deadline."""
        timeout = request_timeout(self.usual_timeout)  # AnswerTimeUp: never sent
        self.timeouts.append(timeout)
        if self.delay > timeout:
            time.sleep(timeout)
            raise AIServiceError("request failed (APITimeoutError)")
        if self.delay:
            time.sleep(self.delay)

    def generate(
        self, system_prompt: str, history: list[ChatMessage], max_tokens: int | None = None,
        reasoning_effort: str | None = None,
    ) -> ChatReply:
        self._wait()
        self.reply_calls.append({
            "system_prompt": system_prompt, "history": history, "max_tokens": max_tokens,
            "reasoning_effort": reasoning_effort,
        })
        if "reply" in self.fail_on:
            raise AIServiceError("simulated outage")
        reply = self.replies.pop(0) if self.replies else self.reply
        if isinstance(reply, Exception):
            raise reply
        return reply if isinstance(reply, ChatReply) else ChatReply(reply)

    def embed_batch(self, texts: list[str], mode: EmbeddingMode) -> list[list[float]]:
        self._wait()
        if "embed" in self.fail_on or (
            self.fail_after_batches is not None and len(self.embed_calls) >= self.fail_after_batches
        ):
            self.embed_calls.append({"texts": list(texts), "mode": mode, "failed": True})
            raise AIServiceError("simulated outage")
        self.embed_calls.append({"texts": list(texts), "mode": mode, "failed": False})
        return [self.vector_for(text) for text in texts]

    def vector_for(self, text: str) -> list[float]:
        if text in self.vectors:
            return self.vectors[text]
        values = [0.0] * self.dimensions
        for word in re.findall(r"[a-z0-9]+", text.lower()):
            values[int(hashlib.sha256(word.encode()).hexdigest(), 16) % self.dimensions] += 1.0
        if not any(values):
            values[0] = 1.0
        return values


class LocalFakeAI(FakeAI):
    """AI_PROVIDER=fake, for clicking through the app locally without
    spending free requests (APP_ENV=development only). The tests' FakeAI,
    except that answers cite the first excerpt, and nothing is recorded,
    since it runs for as long as the server does.

    Requests without excerpts (follow up rewrites) fail like an outage,
    so the user's own question is used for retrieval, as it is when a
    real rewrite fails."""

    reply = (
        "This is a fake answer for local development, so it doesn't read the excerpts: "
        "it always cites the first one [S1]."
    )

    overview_reply = "\n".join(
        [f"POINT: This is fake overview point {n} for local development [S{n}]." for n in range(1, 5)]
        + ["QUESTION: What does this document cover?", "QUESTION: Who is this document for?"]
    )

    def __init__(self, dimensions: int):
        super().__init__(dimensions)
        self.reply = LocalFakeAI.reply

    def generate(
        self, system_prompt: str, history: list[ChatMessage], max_tokens: int | None = None,
        reasoning_effort: str | None = None,
    ) -> ChatReply:
        request_timeout(self.usual_timeout)  # the answer's deadline still applies
        if "<excerpts" not in system_prompt and "<part_summaries" not in system_prompt and "<part_points" not in system_prompt:
            raise AIServiceError("the fake AI only answers from excerpts")
        if "QUESTION:" in system_prompt or "<part_points" in system_prompt:
            # The overview prompt: fake points citing the first excerpts, and fake questions
            return ChatReply(self.overview_reply, "stop", "fake", 0, 0)
        return ChatReply(self.reply, "stop", "fake", 0, 0)

    def embed_batch(self, texts: list[str], mode: EmbeddingMode) -> list[list[float]]:
        request_timeout(self.usual_timeout)
        return [self.vector_for(text) for text in texts]


@lru_cache(maxsize=1)
def default_ai() -> AIClient:
    """The app's one AI client, built from settings on first use: the fake
    one with AI_PROVIDER=fake, otherwise OpenRouterAI. One instance means
    one pacer for the whole process."""
    if settings.ai_provider == "fake":
        return LocalFakeAI(settings.embedding_dimensions)
    return OpenRouterAI.from_settings(settings)
