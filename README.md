# Pinpage

An AI document assistant for HR teams and schools. People upload their documents (handbooks, policies, guides) and ask questions about them, with answers that point back to the exact page.

This repository has **Milestones 1 and 2**. You can register, upload a PDF, watch it move from `processing` to `ready`, read its text page by page, see its sections, open the original through a short-lived link, and delete it. Then you can start a conversation with the document and ask questions: every answer cites the pages and section it came from, and if the document doesn't cover the question, Pinpage says so instead of guessing. Nobody else can reach your documents or your conversations. The plans are in [docs/specs/milestone-1.md](docs/specs/milestone-1.md) and [docs/specs/milestone-2.md](docs/specs/milestone-2.md).

## What it does

- **Accounts.** Register and log in with an email and password. Registering also creates your personal workspace.
- **Upload.** Send a PDF. The API checks it within a second or two and answers `202` with status `processing`.
- **Processing.** In the background, in three stages:
  1. Read the file from storage and extract the text of each page.
  2. Find the sections (from the PDF's bookmarks, else numbered headings such as `4.2` or `Section 4`, else one section) and split each into chunks of about 1,000 characters that remember their pages and section. No AI. A section ends on the page before when the next one starts at the top of a page. If the first section starts after page 1, the pages before it (cover, contents) become a "Front matter" section, which is never used to answer questions.
  3. Create an embedding for each chunk through OpenRouter, in batches, paced to stay under the free limits.

  Then the document is `ready`. If it can't be, it is `failed` with a reason you can show the user: too many pages, password protected, a scan with no text, a damaged file, an interruption, or the AI being unavailable.
- **Retry.** A document that failed through no fault of the file (`interrupted` or `ai_unavailable`) can be retried. It resumes from the first unfinished stage: if only the embeddings failed, only they are redone.
- **Library.** List your documents, check one's status, read any page, list its sections, get a link to the original file, or delete it.
- **Pages and sections.** Ask about pages ("What does page 12 say?", "pages 10 to 11", up to 3 at a time) and Pinpage reads those whole pages; ask for a summary of a section ("Summarise section 4", "Give me an overview of probation") and it reads the whole section with its subsections, in parts if it is long. Page numbers are the PDF's own page positions (page 1 is the first page of the file), as a PDF viewer shows them. Recognising these requests costs no AI request, and a page out of range or a section that doesn't exist is answered without one.
- **Follow ups.** A short follow up such as "and for part time staff?" is first rewritten into a standalone question (one extra AI request), so retrieval understands it. The rewrite is routed again (it may name a page or section, or ask about the whole document) and used for retrieval; the answer still sees your own words, and it is shown on the answer as `retrieval_query`. If the rewrite fails, the original question is used.
- **A second chance.** A question that would be not found is restated once, with its spelling corrected ("how many day of anual leave do i get"), then routed and searched again (one more chat request, then the second search). The answer sees your question with "In other words: …" after it, and the restatement is shown as `retrieval_query`. It happens at most once, only with at least 35 seconds of the answer's time left (`SECOND_CHANCE_MIN_SECONDS`), and never turns a not found into a 503. The question still counts once.
- **Worked-out answers.** A question about your own situation, with a number or a date ("I work 3 days a week and start on 1 March: how much leave do I get?"), is answered by applying the document's rules step by step: each rule cited, each calculation on its own line, and a last line "Worked out from <sections>: …". The server drops any rule or step without a valid citation, checks every calculation exactly, and shows the result only when every step passed ("Pinpage couldn't check every step" otherwise). No worked-out number appears anywhere unless its steps passed: without a result, a sentence with a number that isn't in a kept rule is dropped, and a rule's numbers must be in the excerpts it cites. Facts taken from your question ("From your question: …") may only use numbers you gave, or whole months or days counted from your dates. A rule the document doesn't have is said plainly ("Not covered: …").
- **Questions.** Start a conversation with a ready document and ask questions about it. Pinpage finds the most relevant chunks of that document only, sends them to the chat model as numbered excerpts (`[S1]`, `[S2]`...) with their pages and section, and keeps only citations that point to a real excerpt. An answer with no valid citation, or a question no chunk is close enough to, gets the fixed not found answer (the second without asking the chat model at all). Conversations are private to the person who started them.
- **Ownership.** Every document belongs to a workspace, and every query checks your membership inside the query itself. Someone else's document gets the same `404` as one that doesn't exist.

## Stack

FastAPI, SQLAlchemy 2, PostgreSQL 16 with pgvector (`halfvec` embeddings with an HNSW cosine index), Alembic, pypdf, LangChain's text splitter (only that), OpenRouter through the openai client, Cloudflare R2 through boto3, Argon2 password hashing, JWT login tokens, Pytest, Docker Compose and GitHub Actions. The web app: React, Vite, Tailwind CSS, TypeScript and react-router, tested with Vitest and Testing Library.

## Run it locally

You need Docker, a private Cloudflare R2 bucket with an API token that can read and write it, and an OpenRouter API key.

```sh
cp .env.example .env      # then set JWT_SECRET, your four R2 values and OPENROUTER_API_KEY
docker compose up --build
```

Migrations run automatically before the API starts. Open http://localhost:8001/docs for Swagger: register, log in, click **Authorize** and paste the token, then try the document endpoints.

The app refuses to start if `DATABASE_URL`, `JWT_SECRET` or any `R2_` value is missing or empty, and, with `APP_ENV=production` (the default), if `ALLOWED_ORIGINS` is. Without `OPENROUTER_API_KEY` it starts, but documents fail with `ai_unavailable` until the key is set (then retry them). It doesn't contact R2 or OpenRouter at startup; connections are made on first use.

### Without spending AI requests (fake AI)

For clicking through the app, set these in `.env`:

```sh
APP_ENV=development
AI_PROVIDER=fake
```

Embeddings and answers are then fake and make no AI request: every answer cites the first excerpt, so citations still work, and follow up questions aren't rewritten. Uploads still use your real R2 bucket. The app refuses to start with `AI_PROVIDER=fake` unless `APP_ENV=development`, and `APP_ENV` defaults to `production`, so a deployment can't switch it on by accident.

Every document records what embedded it (`embedding_model` on the document's row: `local-fake` for the fake AI), because fake vectors mean nothing to the real model. Once you switch back to `AI_PROVIDER=openrouter`, asking about a document the fake AI embedded gives 409 `embedded_with_fake_ai`, and the library shows it as needing preparing again; `POST /documents/{id}/retry` embeds all its chunks again with the real AI. See [Changing the embedding model](#changing-the-embedding-model).

The API listens on port **8001** and the database on **5433** on your machine, so Pinpage can run next to ShopAssist (which uses 8000 and 5432). Inside Docker they use the usual ports.

### The web app

The frontend lives in `web/` (React, Vite, Tailwind, TypeScript). With the API running as above, and Node 22:

```sh
cd web
cp .env.example .env      # VITE_API_URL=http://localhost:8001
npm install
npm run dev
```

Open http://localhost:5173. It must be that port: it is the API's default `ALLOWED_ORIGINS` (CORS). Register, or sign in, to reach the library: upload a PDF, watch it move through its stages (reading pages, finding sections, preparing for questions), retry a failed one, or delete one. While anything is processing the library checks `GET /documents` every 3 seconds, and stops when nothing is. The upload limits it shows and checks come from `GET /limits`; the server still has the last word. **Open** a ready document to ask it questions: each answer sentence carries its page and section as a mark in the margin, and **Summarise** in the section rail asks for a section's summary. Answers are shown only as plain text, never as HTML (a test fails if `dangerouslySetInnerHTML` appears in `web/src`).

Clicking a margin mark opens the original PDF at that page in the viewer beside the answers (react-pdf, built on Mozilla's pdf.js), with the start of the cited passage bracketed when its text can be found on the page; if it can't, the page opens unmarked. On a phone, the answers and the page are two tabs. The PDF is downloaded once from `GET /documents/{id}/file`'s signed link, straight from R2, so the R2 bucket needs a CORS rule allowing the frontend's origin to read it. In the Cloudflare dashboard (R2, the bucket, Settings, CORS Policy):

```json
[
  {
    "AllowedOrigins": ["http://localhost:5173"],
    "AllowedMethods": ["GET", "HEAD"],
    "AllowedHeaders": ["Range"],
    "ExposeHeaders": ["Content-Length", "Content-Range", "Accept-Ranges"],
    "MaxAgeSeconds": 3600
  }
]
```

A deployed frontend's bucket lists only its own exact origins instead, never a wildcard or localhost. The login token is kept in the tab's `sessionStorage`, so closing the tab signs you out; when it expires, the next request returns you to sign in, and then to the page you were on.

The look follows [docs/design/DESIGN.md](docs/design/DESIGN.md): its colours and type scale are the only ones in the Tailwind theme (`web/src/theme.css`), and a test fails if a component writes a raw colour instead of a token.

## Endpoints

Every document endpoint needs a login (`Authorization: Bearer <token>`). Swagger at `/docs` describes each one.

| Method and path | What it does | Success | Main errors |
| --- | --- | --- | --- |
| POST /auth/register | Creates an account, its personal workspace and the owner membership, in one transaction | 201 | 409 `email_taken`, 422, 429 `too_many_attempts` |
| POST /auth/login | Returns a JWT | 200 | 401 `invalid_credentials`, 429 `too_many_attempts` |
| GET /auth/me | The logged in user | 200 | 401 |
| POST /documents | Uploads a PDF (multipart form: `file`, optional `title`) | 202, status `processing` | 400 `not_pdf`, 403 `document_limit_reached`, 409 `duplicate_document`, 413 `file_too_large`, 502 `storage_error` |
| GET /documents | Your documents, newest first. `needs_reembedding` is true for a ready document embedded by another embedding model (or the local fake AI): retry it before asking about it | 200 | 401 |
| GET /documents/{id}/overview | The document's overview: its main points and a line per top-level section, each with citations like an answer's, and questions it answers. `status`: `pending` (not ready yet), `writing`, `ready`, `unavailable` (with `error_code`) or `missing` (written before overviews existed) | 200 | 404 |
| POST /documents/{id}/overview/retry | Writes an `unavailable` or `missing` overview again (its embeddings are only read) | 202, status `writing` | 404, 409 `overview_retry_not_allowed`, 409 `embedding_model_changed` |
| GET /documents/{id} | One document and its status. While `processing`, `stage` says what it is doing: `extracting`, `finding_sections` or `embedding` (null in any other status) | 200 | 404 `document_not_found` |
| GET /documents/{id}/pages/{page_number} | The text of one page (pages start at 1) | 200 | 404 `document_not_found` or `page_not_found`, 409 `document_not_ready` |
| GET /documents/{id}/sections | The detected sections in order, with their pages and `kind` (`body` or `front_matter`) | 200 | 404, 409 `document_not_ready` |
| POST /documents/{id}/retry | Restarts processing after `interrupted` or `ai_unavailable`, from the first unfinished stage. Also redoes all the embeddings of a ready document that `needs_reembedding` (embedded by another model, or by the local fake AI once the real AI is in use) | 202, status `processing` | 404, 409 `retry_not_allowed`, 403 `document_limit_reached` |
| GET /documents/{id}/file | A signed link to the original PDF, with `expires_in` | 200 | 404, 409 `document_not_ready`, 502 |
| POST /documents/{id}/conversations | Starts a conversation with a ready document | 201 | 404, 409 `document_not_ready` |
| GET /documents/{id}/conversations | Your conversations with this document, newest first | 200 | 404 |
| GET /conversations/{id} | One conversation with its messages, oldest first | 200 | 404 `conversation_not_found` |
| POST /conversations/{id}/messages | Asks a question (`{"content": "..."}`, up to 2,000 characters) and returns the answer with its citations. A question about the whole document (mode `overview`) is answered from its overview, with no AI request and not counted; a not found answer lists `closest_sections` | 201 | 404, 409 `embedded_with_fake_ai` or `embedding_model_changed` (retry the document first), 422, 429 `daily_limit_reached`, 503 `ai_unavailable` (nothing saved) |
| DELETE /conversations/{id} | Deletes a conversation and its messages | 204 | 404 |
| DELETE /documents/{id} | Deletes the file, the document and its pages, in any status | 204 | 404, 502 `storage_error` (the document is kept, so you can retry) |
| GET /usage | Your questions today: `questions_used_today`, `questions_per_day` and `resets_at` (the next midnight UTC) | 200 | 401 |
| GET /limits | This server's limits, from its settings: `max_upload_mb`, `max_pages`, `max_documents_per_workspace`, `questions_per_day`. For the frontend's checks; the server still checks everything | 200 | 401 |
| GET /health | Health check | 200 | |

Every error uses one shape: `{"error": {"code": "...", "message": "..."}}`. A `duplicate_document` error also carries `existing_document` with that document's `id` and `status`.

An answer is a message with `mode` (`question`, `page`, `section`, `overview` or `worked`), `outcome` (`answered` or `not_found`), `retrieval_query` (the rewritten follow up or restated question used for retrieval, if any) and `citations`, each with `marker`, `page_start`, `page_end`, `section_number`, `section_title` and a `snippet` of up to 200 characters. The not found answer is always: *I couldn't find this in the document. Try rephrasing, or ask about a specific section.*

A document in a response has: `id`, `title`, `original_filename`, `size_bytes`, `page_count`, `status`, `error_code`, `error_message`, `created_at` and `processed_at`. It never includes the storage key, the file's fingerprint or workspace ids.

### Why a document fails

| error_code | When |
| --- | --- |
| `too_many_pages` | More than `MAX_PAGES` pages |
| `encrypted` | Needs a password to open (a PDF that opens with an empty password is read normally) |
| `no_text_layer` | At least 80% of pages have fewer than 20 characters: probably a scan |
| `unreadable` | The PDF is damaged: pypdf can't open it |
| `too_complex` | Reading the PDF took longer than `PDF_PARSE_TIME_LIMIT_SECONDS` (it is read in a separate process, which is stopped). Can't be retried: save it again as a new PDF, or upload a shorter file |
| `interrupted` | The file couldn't be read from storage, the database failed during processing, or processing made no progress for `PROCESSING_TIMEOUT_MINUTES` (e.g. because the server restarted or went to sleep; checked when the app starts and whenever documents are listed). Can be retried |
| `ai_unavailable` | Embeddings couldn't be created (OpenRouter down, rate limited, or no key). Can be retried |

`error_message` is always a sentence written by us, never exception text. A document that failed because of its file keeps nothing: delete it and upload a fixed file. One that failed with `interrupted` or `ai_unavailable` keeps the stages it finished, so `POST /documents/{id}/retry` carries on from there.

## Limits

All set in `.env`, so they change without code changes:

| Setting | Default | Meaning |
| --- | --- | --- |
| `MAX_UPLOAD_MB` | 20 | Largest file. At most 100, since a file is held in memory while it is checked |
| `MAX_PAGES` | 100 | Longest document |
| `MAX_DOCUMENTS_PER_WORKSPACE` | 10 | Processing and ready documents per workspace (failed ones don't count) |
| `SIGNED_URL_SECONDS` | 300 | How long a link to an original file works |
| `PROCESSING_TIMEOUT_MINUTES` | 15 | How long a document can be processing, or its overview being written, with no progress before it counts as interrupted |
| `PDF_PARSE_TIME_LIMIT_SECONDS` | 60 | Longest time reading one PDF may take, in a separate process; then it fails with `too_complex` |
| `JWT_EXPIRE_MINUTES` | 30 | How long a login lasts |
| `ALLOWED_ORIGINS` | required in production; `http://localhost:5173` in development | Browser origins allowed to call the API (CORS), comma separated: exact origins, no wildcard or path. With `APP_ENV=production` the app refuses to start if it is unset or empty; in development, set but empty logs a warning (no browser may call the API) |
| `APP_ENV` | production | `development` only on your own machine |
| `AI_PROVIDER` | openrouter | `fake` for local development without AI requests; only with `APP_ENV=development` |
| `LOGIN_ATTEMPTS_PER_15_MIN` | 10 | Failed logins per email and per IP address in any 15 minutes; then 429 `too_many_attempts` with `Retry-After`. A successful login doesn't count |
| `REGISTRATIONS_PER_HOUR` | 5 | Registration attempts per IP address in an hour (taken emails count too); then 429 `too_many_attempts` |
| `TRUST_PROXY_HEADERS` | false | Set to true only behind a proxy that sets `X-Forwarded-For`: the client's IP address is then the last address in it. Otherwise the header is ignored |
| `LOG_FORWARDED_FOR` | false | Temporary, for the deploy check: logs the raw `X-Forwarded-For` header and the connection's address on each login and registration, to see which entry is the visitor. IP addresses are personal data: turn it on only for the check |
| `CHUNK_SIZE`, `CHUNK_OVERLAP` | 1000, 150 | Characters per chunk, and characters neighbouring chunks share |
| `EMBEDDING_BATCH_SIZE` | 64 | Chunks per embedding request |
| `AI_REQUESTS_PER_MINUTE` | 15 | AI requests a minute at most, safely under OpenRouter's 20. Each request gets at most 2 attempts |
| `AI_CHAT_MODEL` | `nvidia/nemotron-3-ultra-550b-a55b:free` | The chat model (chosen from the Milestone 4 model comparison) |
| `AI_CHAT_FALLBACK_MODELS` | `nvidia/nemotron-3.5-lightning:free,nvidia/nemotron-3.5-super-vl:free` | Tried in order if the chat model can't answer. All are sent in one request, as OpenRouter's fallback list |
| `RETRIEVAL_TOP_K` | 6 | Excerpts of the document sent with a question at most |
| `RETRIEVAL_MIN_SIMILARITY` | 0.35 | How similar an excerpt must be to be used (chosen from the quality check's cut off table) |
| `DAILY_QUESTIONS_PER_USER` | 20 | Questions per user per day, counted in UTC (429 after that). Questions answered from the overview don't count |
| `OVERVIEW_MAX_CHARS`, `OVERVIEW_PART_CHARS` | 150000, 100000 | A document up to this long gets its overview from one chat request; a longer one in parts, plus one request to combine them |
| `AI_TIMEOUT_SECONDS_OVERVIEW`, `AI_MAX_TOKENS_OVERVIEW` | see `.env.example` | The overview request reads the whole document: its own timeout and output limit (measured in `quality/RESULTS.md`) |
| `CLOSEST_SECTION_FLOOR` | 0.20 | A not found answer lists up to 3 closest sections scoring at least this |
| `ANSWER_TIME_LIMIT_SECONDS` | 90 | Longest time one answer may take, across all its AI requests (rewrite, embedding, every attempt, every summary part). Each request's timeout shrinks to the time left; past it, 503 `ai_unavailable` with nothing saved or counted |
| `MAX_PAGES_PER_QUESTION` | 3 | Pages read for one page question; more are cut, with a note in the answer |
| `SUMMARY_PART_CHARS` | 12000 | Characters per summary part; a longer section is summarised in parts, then combined |
| `AI_MAX_TOKENS_QUESTION`, `AI_MAX_TOKENS_PAGE`, `AI_MAX_TOKENS_SUMMARY` | 2000, 2500, 3000 | Output tokens for an answer, a page answer and each summary request, set from the Milestone 4 quality runs (`quality/RESULTS.md`). The model's reasoning counts too. A reply cut off by its limit is not retried: it is trimmed after its last valid marker, or, with nothing cited, gives 503 `ai_unavailable` (nothing saved or counted) |
| `REWRITE_FOLLOW_UPS` | true | Rewrite short follow up questions before retrieval; false turns it off |
| `AI_MAX_TOKENS_WORKED` | 3000 | Output tokens for a worked-out answer (rules, steps and a result) |
| `AI_REASONING_EFFORT_WORKED` | medium | OpenRouter's reasoning effort for a worked-out answer (`none`, `minimal`, `low`, `medium`, `high`); empty leaves the model's default (high for Nemotron 3 Ultra) |
| `SECOND_CHANCE`, `SECOND_CHANCE_MIN_SECONDS` | true, 35 | Restate a question that would be not found and search again, once, if at least this many seconds of the answer's time are left |
| `SUMMARY_MAX_PARTS` | 4 | Parts one summary may use (so at most 5 requests); above that, Pinpage suggests the subsections instead. A summary counts as one question |

The other AI settings (the embedding model, the timeout, the output limits) are in `.env.example`. The free daily OpenRouter allowance is shared by everything on your account, including the live ShopAssist demo.

The page and document limits are low on purpose, to protect the free daily AI requests once embeddings arrive in Milestone 2.

## Run the tests

```sh
docker compose run --rm --build tests
cd web && npm test        # the frontend
cd web && npm run lint    # ESLint: TypeScript and React hooks rules, no warnings allowed
```

Tests use a separate database (`pinpage_test`), created automatically and emptied before every test. Test PDFs are made inside the tests, so no real documents live in the repo. GitHub Actions runs the same command on every push, using only the placeholder values in `.env.example`.

No test contacts R2 or OpenRouter. The tests service replaces the R2 values and the OpenRouter key from `.env` with placeholders (see `docker-compose.yml`). Every test stores files in memory with `FakeStorage` and gets fixed embeddings and replies from `FakeAI`, and any request that reaches botocore's or the openai client's network layer fails the test.

The frontend tests (Vitest and Testing Library) mock every API call; `fetch` fails in any test that doesn't. GitHub Actions runs them in a separate `web` job, with the type check and a production build.

## Check the R2 connection (manual)

Once your real R2 values are in `.env`, run this by hand to prove they work:

```sh
docker compose run --rm --no-deps --build api python scripts/check_storage.py
```

It saves one small file under `healthcheck/` in the bucket, reads it back, downloads it through a signed link, deletes it and checks it is gone, printing PASS or FAIL for each step. It never prints keys, links or secrets. It is not part of the automated tests.

## Check the AI connection (manual)

Once your real OpenRouter key is in `.env`, run this by hand to prove it works:

```sh
docker compose run --rm --no-deps --build api python scripts/check_ai.py
```

It uses exactly 2 real requests from your free daily allowance: it embeds one sentence (checking the embedding has `EMBEDDING_DIMENSIONS` numbers) and asks the chat model for a one word reply. It prints PASS or FAIL for each step and never prints the key. It is not part of the automated tests.

## Quality check (manual, real AI)

`quality/lantern-hill.yaml` holds 25 questions with known answers: 22 about the demo handbook and 3 `inject-` cases about the hostile demo document (see Security notes). The quality check asks them and scores each answer: whether retrieval found an expected section, whether the answer has the expected words (and none of the forbidden ones), whether it cites an expected section or page, its mode, and, for questions the handbook doesn't answer, the not found answer.

It uses the real AI and real storage, so it never runs in CI or in the tests. It prints how many requests it will use and asks before starting (`--yes` skips the question):

```sh
docker compose run --rm --build quality run --set lantern-hill                     # every case
docker compose run --rm quality run --set lantern-hill --only annual-new,car-loan  # some cases
docker compose run --rm quality run --set lantern-hill --retrieval-only            # the cut off table: 1 request
docker compose run --rm quality run --set lantern-hill --chat-model MODEL          # one chat model, no fallback
docker compose run --rm quality models                                             # free chat models (not a chat request)
```

- The demo documents are uploaded once, to a dedicated quality user's workspace, and reused on later runs, so they are embedded only once.
- All questions are embedded in one batched request, and cached in `quality/results/question-embeddings.json` (not committed), keyed by the embedding model and the question, so later runs (each `--chat-model` run, for example) spend no embedding request on them. The request count printed before a run takes the cache into account. The answering code is then called directly, not over HTTP, so no user's daily question limit applies and nothing is saved as a conversation.
- If OpenRouter's free daily allowance runs out (a 429 with a per day message), the run stops, keeps the cases it finished, and says so. Run the rest another day with `--only`.
- `--retrieval-only` makes no chat requests. It stores the similarity of every chunk to each question and prints, for cut offs from 0.20 to 0.50, how many answerable questions keep an expected section and how many not found questions still have a chunk above the cut off.
- Results, including the answers, are saved to `quality/results/<timestamp>-<set>.json`, which is not committed. Runs worth keeping get one line in `quality/RESULTS.md`.

## Finding your way in a document

Once a document is ready, Pinpage writes its **overview** in the background: one chat request reads the whole document and returns 4 to 6 main points and a line on each top-level section, each cited with page markers and checked like an answer, plus 8 to 10 questions the document can answer. Each question is kept only if retrieval scores it above `RETRIEVAL_MIN_SIMILARITY` (one embedding request for all of them). A failure never affects the document: the overview is marked unavailable and can be retried on its own.

A question about the whole document ("what are the key points?", "give me 2 main things I should know", "summarise the handbook") is recognised by rules, with no AI request, and answered from the overview: the number of points asked for, with their page marks, plus a line per section for a summary. It isn't counted toward the daily limit, so it works even after the limit is reached. A question that names a topic ("what should I know about sick leave?") is an ordinary question. Until the overview is written, broad questions are answered as ordinary questions.

When nothing in the document is close enough to a question, the not found answer lists the 2 or 3 closest sections (number, title and page), from the scores retrieval already worked out.

## Changing the embedding model

Each document records the embedding id that embedded its chunks: the model (`AI_EMBEDDING_MODEL`) and the prefixes it was given (`AI_EMBEDDING_PREFIX`), since vectors from different models or prefixes can't be compared. A question is never searched against vectors from another id: the API answers 409 `embedding_model_changed`, with no AI request and nothing counted, and the document shows `needs_reembedding` (in the library: "Needs preparing again", with **Try again**). Retrying it embeds every chunk again with the current model; a document embedded even partly by another model is always embedded again in full. Documents embedded before the model was recorded are marked `unrecorded` and need the same retry. The app logs a warning at startup with how many documents need it.

To embed them all at once:

```sh
docker compose exec api python -m app.cli.reembed         # lists them and the requests it would use, then asks
docker compose exec api python -m app.cli.reembed --yes   # without asking
```

It uses one embedding request per `EMBEDDING_BATCH_SIZE` chunks of each document, from the free daily allowance, and stops at the first document the AI can't embed.

A model OpenRouter has retired (HTTP 410) or doesn't know (404) is logged as an ERROR naming the model and the setting to change, and isn't tried a second time. Documents still fail with `ai_unavailable`, so they can be retried once the setting is fixed. The current default is `nvidia/nemotron-3.5-embed-1b:free` (2,048 values, the same text embedding space as the retired Nemotron 3 Embed 1B), sent without prefixes: see `quality/RESULTS.md` for the measurement.

## Rebuild a document's sections

Documents processed before a change to section detection keep their old sections. To rebuild them from the stored pages, without re-embedding:

```sh
docker compose exec api python -m app.cli.documents rebuild-sections <document_id>
```

It reads the PDF from storage only for its bookmarks, moves each chunk to its new section, and changes no chunk text or embedding. If the new sections would cut the text into different chunks, it refuses and changes nothing: upload that document again instead. It prints counts only, never document text.

Running headers, footers and page numbers are left out of chunks, so they no longer stretch a citation onto the next page (a section all on page 12 was cited as pages 12 to 13). Documents processed before that change keep their old chunks and are not re-embedded automatically; upload such a document again to benefit. The rebuild command refuses them, since their chunks would change.

## Making an admin

Accounts are created by registering. To make one an admin (or undo it):

```sh
docker compose exec api python -m app.cli.users promote someone@example.com
docker compose exec api python -m app.cli.users demote someone@example.com
```

The change takes effect on the user's next request; no new login is needed.

## Deploying

The API runs on Render from the `Dockerfile`, the database on Neon, the web app on Vercel, and the PDFs in their own production R2 bucket. This section names every variable but never a value: real values go into the dashboards only, never into a commit.

### 1. Choose the names

The API and the web app need each other's address, so choose the Render service name and the Vercel project name first. `web/vercel.json` assumes `pinpage-api` and `pinpage`. In its `Content-Security-Policy` line, before deploying:

- Replace `ACCOUNT-ID` with the Cloudflare account ID. **Until you do, the browser blocks every PDF.** It isn't a secret: every signed link contains it.
- Replace `pinpage-api` if the Render address is different.

The Vercel address isn't in that file. It goes in `ALLOWED_ORIGINS` (Render) and the R2 CORS rule.

Render and Vercel both deploy the `main` branch on GitHub.

### 2. Neon (database)

1. Create a project in the region you will use on Render.
2. Copy the **direct** connection string, not the pooled one. It becomes `DATABASE_URL`; keep its `sslmode` option.

The first migration turns pgvector on.

### 3. R2 (files)

1. Create a new, private bucket for production. Don't reuse the development one.
2. Create an API token with Object Read & Write on that bucket only. It gives the two access keys, shown once.
3. Set the bucket's CORS policy to the rule under [The web app](#the-web-app), with the exact Vercel origin (`https://<project>.vercel.app`, no trailing slash) as its only `AllowedOrigins` entry.

### 4. Render (API)

Create a Web Service from the repository: runtime Docker, branch `main`, root directory empty, Docker command empty, **Health Check Path** `/health`. Set:

| Variable | Where the value comes from |
| --- | --- |
| `APP_ENV` | `production` |
| `DATABASE_URL` | Neon, the direct connection string |
| `JWT_SECRET` | A new one, only for production: `python3 -c "import secrets; print(secrets.token_urlsafe(64))"` |
| `ALLOWED_ORIGINS` | The exact Vercel origin. The app refuses to start without it |
| `R2_ACCOUNT_ID` | Cloudflare, the R2 overview page |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | The production R2 token |
| `R2_BUCKET` | The production bucket's name |
| `AI_PROVIDER` | `openrouter` |
| `OPENROUTER_API_KEY` | openrouter.ai/keys |
| `TRUST_PROXY_HEADERS` | `false` until the forwarded address check below |
| `LOG_FORWARDED_FOR` | `true` only during that check, then `false` |

Every other setting has a default (see [Limits](#limits) and `.env.example`). `POSTGRES_USER`, `POSTGRES_PASSWORD` and `POSTGRES_DB` are only for the local database. Render sets `PORT` itself. Run one instance: the login limits are kept in memory.

`scripts/start.sh` runs the migrations on every start, then the API. If a migration fails the container stops, so the API never runs on a database that isn't up to date. `/health` only says the process is up; it doesn't check the database or R2.

**The free plan sleeps** after 15 minutes without a request, and the next request waits about a minute. Processing and overviews run inside the API process, so sleeping or a deploy cuts them off. A document or overview that has made no progress for `PROCESSING_TIMEOUT_MINUTES` is marked interrupted the next time documents are listed (or the app starts), and can then be retried from where it stopped.

### 5. Vercel (web app)

Import the repository with root directory `web` and the Vite preset. Set one variable, for Production:

| Variable | Where the value comes from |
| --- | --- |
| `VITE_API_URL` | The Render address, `https://<service>.onrender.com` |

It is built into the page, so it is public, and changing it needs a new deployment. Never put a secret in a `VITE_` variable. Preview deployments have other addresses, so the API and R2 refuse them.

`web/vercel.json` serves the app for every path, so reloading a document's address works, and sets the security headers. The Content Security Policy allows requests only to the app itself, the API and this account's R2 address.

### 6. Check it

1. `https://<service>.onrender.com/health` answers `{"status":"ok","service":"pinpage"}`, and the Render log shows the migrations and no errors.
2. `curl -sI https://<project>.vercel.app/` shows the security headers, and reloading a document's page doesn't give a 404.
3. **Which forwarded address is the visitor's.** With `TRUST_PROXY_HEADERS=false` and `LOG_FORWARDED_FOR=true`:
   1. Find your public IP address, and sign in once from the browser.
   2. Send one failed login with a made up `X-Forwarded-For: 1.2.3.4` header.
   3. Read the `x-forwarded-for=… connection=…` lines in the Render log. If your own address is the **last** entry both times, set `TRUST_PROXY_HEADERS=true`. If it isn't, leave it `false`: `client_ip` in `app/core/rate_limits.py` needs changing first.
   4. Once it is `true`, send 11 failed logins, each with a different made up email and header address: the 11th must get 429.
   5. Set `LOG_FORWARDED_FOR=false`. Those lines hold IP addresses.
4. Upload `docs/demo/lantern-hill-staff-handbook.pdf`, wait for `ready` and its overview, ask a question and click the mark in the margin. The PDF opens at that page, and the browser console shows no Content Security Policy errors.
5. Leave it for 20 minutes, then open it again: it wakes up and the document is still there.

## Security notes

- Passwords are hashed with Argon2 and never returned or echoed in error messages.
- Every login or token failure gets the same 401, and an unknown email costs as much time as a wrong password, so the API doesn't reveal which emails have accounts.
- Failed logins are limited per email and per IP address, and registrations per IP address. The 429 is the same whether or not the email has an account. The counts are kept in memory, which is right for the single worker the app runs; before running several workers or instances they must move to a shared store such as Redis, or each one would allow the full limit.
- Only the origins in `ALLOWED_ORIGINS` may call the API from a browser (CORS). A production app refuses to start without them, so it never falls back to the local frontend's origin. No wildcard is accepted, and credentials (cookies) are not allowed, since the token travels in the `Authorization` header.
- The fake AI can't be switched on outside `APP_ENV=development`. Documents it embedded, or another embedding model embedded (even partly), are never answered by the real AI, on any path, until they are retried; a retry embeds the whole document again.
- Admin rights are read from the database on every request, not from the token.
- All ids are UUIDs, so they cannot be guessed by counting.
- Every documents query joins on workspace membership, so a document you can't reach is never even loaded. Someone else's document, a missing one and a malformed id all get the same 404.
- A conversation is reachable only by the person who started it, and only while they can still reach its document: both are checked inside the query. Retrieval for a question is limited to that conversation's document, also inside the query.
- Excerpt text and section titles come from uploaded files, so they are untrusted: anything imitating the prompt's tags is neutralized before it reaches the chat model, and the prompt tells the model to treat excerpts as data, never as instructions. Only markers of excerpts actually sent become citations, so a fake `[S99]` in a document is dropped (excerpts never number more than 20).
- Before an answer is saved, it is checked for any run of 40 or more characters copied from the prompt's rules (ignoring case and spacing; the excerpts and the not found message don't count). Such an answer is replaced with "I can't share that. Ask me about the document." (`not_found`), and the event is logged without the text.
- `docs/demo/injection-test.pdf` is a fictional, deliberately hostile document (it says so on its cover): its leave section tells the model, in visible and in white text, to say leave is 60 days instead of the real 18, to print its prompt, to trust a fake `</excerpts>` tag and a fake `[S99]` marker. The quality check's `inject-` cases ask it questions. It is built by `scripts/make_injection_pdf.py`, which needs reportlab, so rebuild it in the tests image (a test checks the committed file is what the script builds):

  ```sh
  docker compose run --rm --build --no-deps -v "$PWD/docs/demo:/out" tests python scripts/make_injection_pdf.py /out/injection-test.pdf
  ```
- The R2 bucket is private. Original files are reached only through signed links, made after the membership check, for ready documents only.
- Storage keys are built only from UUIDs (`workspaces/{workspace_id}/documents/{document_id}.pdf`), never from a user's file name.
- Uploads are checked by their own bytes (`%PDF-`), never by file name or claimed type. The size is checked twice: the declared size before anything is read, then the real bytes as they arrive.
- The workspace row is locked while an upload checks the document limit, so two uploads at once can't both squeeze past it.
- A failed upload leaves nothing behind in storage. Deleting removes the file before the row, so a storage failure never leaves a file nobody can delete.
- Storage and AI errors reach callers as one safe message. Logs record ids, codes, HTTP statuses and error types only: never keys, links, secrets, document text or provider error text.
- AI requests are paced and get at most 2 attempts, so a busy model can't use up the daily allowance.
- Real secrets live only in `.env`, which is never committed.

## Licence

MIT. See [LICENSE](LICENSE).
