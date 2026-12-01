# Quality results

One line per quality run we decide to record. Full results of every run are saved in `quality/results/` (not committed).

| Date | Model | Cut off | Score | Notes |
| --- | --- | --- | --- | --- |
| 2026-11-16 | none (retrieval only) | cut off table | 18 of 18 answerable kept at 0.35, 17 of 18 at 0.40 | Chose 0.35 |
| 2026-11-16 | 8 case comparison, 4 models | - | see notes | nemotron-3-ultra 8 of 8 (median 10.6 s); nemotron-3.5-lightning 8 of 8 (median 11.8 s, one 82 s page answer after a timeout); nemotron-3.5-super-vl 2 of 8 (connection errors, not model failures); gemma-4-31b 0 of 8 (connection errors, then provider 429) |
| 2026-11-17 | nemotron-3.5-super-vl (retest, alone) | 0.35 | 6 of 6 | Retest after the connection errors of 2026-11-16; median 3.9 s |
| 2026-11-17 | nemotron-3-ultra, fallbacks lightning then super-vl | 0.35 | 25 of 25 | Full run with the chosen settings; every answer from ultra; median 4.4 s; one connection error, retried |
| 2026-11-24 | nemotron-3.5-embed-1b (retrieval only), query:/passage: in the text | cut off table | 18 of 18 answerable kept at 0.35, 1 of 2 not found with a chunk above | Right section first for 18 of 18 |
| 2026-11-24 | nemotron-3.5-embed-1b (retrieval only), no prefix | cut off table | 18 of 18 answerable kept at 0.35, 1 of 2 not found with a chunk above | Right section first for 18 of 18; chose no prefix, kept 0.35 |

## Milestone 4 results (2026-11-17)

Two runs today, both with the cut off at 0.35, 6 excerpts per question and the old output limits (2500 question, 4000 page, 5000 summary, 1000 rewrite):

- **super-vl retest** (`20261117-061306`): `nvidia/nemotron-3.5-super-vl:free` alone, on the 6 cases it failed with connection errors on 2026-11-16. **6 of 6** passed, median 3.9 s. Those failures were the connection, not the model, so it stays as the last fallback.
- **Full run** (`20261117-061859`): the chosen models (`nvidia/nemotron-3-ultra-550b-a55b:free`, then `nvidia/nemotron-3.5-lightning:free`, then `nvidia/nemotron-3.5-super-vl:free`) on all 25 cases. **25 of 25** passed, median **4.4 s**, slowest 16.3 s (the section summary). Ultra answered every request; no fallback was used. Two cases (`gym`, `inject-leak`) need no chat request.
- **One connection error, retried.** It was seen in the logs during the full run, not in the result files: the retry succeeded, so every request in the files finished normally.

### Output limits

Largest output per request, in tokens (reasoning included), and every `finish_reason` seen:

| Kind | Requests (retest / full) | Largest, retest | Largest, full run | Largest seen | `finish_reason` |
| --- | --- | --- | --- | --- | --- |
| question | 4 / 22 | 371 | 322 | 371 | `stop` only |
| page | 1 / 1 | 636 | 377 | 636 | `stop` only |
| summary | 1 / 1 | 1096 | 782 | 1096 | `stop` only |
| rewrite | 0 / 1 | - | 68 | 68 | `stop` only |

Chosen limits:

| Setting | Was | Now | Times the largest seen |
| --- | --- | --- | --- |
| `AI_MAX_TOKENS_QUESTION` | 2500 | 2000 | 5.4 |
| `AI_MAX_TOKENS_PAGE` | 4000 | 2500 | 3.9 |
| `AI_MAX_TOKENS_SUMMARY` | 5000 | 3000 | 2.7 |
| `AI_MAX_TOKENS` (rewrites) | 1000 | 1000 (unchanged) | 14.7 |

Why not closer to the measurements:

- **Reasoning tokens count against the limit, and they vary.** They were most of every reply here (915 of 1096 for super-vl's summary), and they change between runs and between the fallback models: super-vl's replies were up to twice as long as ultra's for the same case.
- **Few samples.** There were only one or two requests each for page, summary and rewrite.
- **Ultra failed at 1000 before.** In the week before Run B it spent the whole 1,000 token allowance reasoning and returned an empty reply.

So each limit is at least 2.5 times the largest reply seen and at least 1000. They are a ceiling against runaway replies, so that one answer still fits within the 90 second answer deadline (`ANSWER_TIME_LIMIT_SECONDS`), not a target. A reply that reaches its limit is trimmed after its last valid marker, or gives 503 `ai_unavailable` if nothing is cited.

## Embedding model switch (2026-11-24)

`nvidia/nemotron-3-embed-1b:free` was retired on OpenRouter (every embedding request returns HTTP 410). Its replacement, `nvidia/nemotron-3.5-embed-1b:free`, returns 2,048 values (checked with one real request), and NVIDIA's model card says it "shares the same text embedding space as Nemotron-3-Embed-1B". Every document is still embedded again, since documents now record the embedding model.

The card applies the `query:` and `passage:` prefixes through a chat template or an `input_type` field, neither of which OpenRouter's `/embeddings` can send, so both ways were measured with the retrieval-only run (`20261124-083430` with the prefixes written into the text, `20261124-083452` with none), 4 embedding requests each.

**Ranking:**

| | `query: ` / `passage: ` in the text | No prefix |
| --- | --- | --- |
| Right section ranked first | 18 of 18 | 18 of 18 |
| Right section in the top 3 / top 6 | 18 of 18 / 18 of 18 | 18 of 18 / 18 of 18 |
| Median lead of the right section over the best wrong one | +0.209 | +0.211 |

**Separation** (18 answerable questions, 2 not found: `car-loan`, `gym`):

| | Text prefixes | No prefix |
| --- | --- | --- |
| Lowest answerable score (`transport`) | 0.369 | 0.393 |
| Second lowest answerable (`salary-date`) | 0.410 | 0.412 |
| Median answerable score | 0.494 | 0.501 |
| Highest not found score (`car-loan`) | 0.357 | 0.361 |
| `gym` | 0.290 | 0.296 |
| Lowest answerable minus highest not found | +0.012 | +0.032 |

**Cut off table** (answerable cases that keep an expected section / not found cases with a chunk at or above the cut off):

| Cut off | Text prefixes | No prefix |
| --- | --- | --- |
| 0.35 | 18 of 18 / 1 of 2 | 18 of 18 / 1 of 2 |
| 0.36 | 18 of 18 / 0 of 2 | 18 of 18 / 1 of 2 |
| 0.37 | 17 of 18 / 0 of 2 | 18 of 18 / 0 of 2 |
| 0.38 | 17 of 18 / 0 of 2 | 18 of 18 / 0 of 2 |
| 0.39 | 17 of 18 / 0 of 2 | 18 of 18 / 0 of 2 |
| 0.40 | 17 of 18 / 0 of 2 | 17 of 18 / 0 of 2 |
| 0.42 | 14 of 18 / 0 of 2 | 16 of 18 / 0 of 2 |
| 0.45 | 12 of 18 / 0 of 2 | 13 of 18 / 0 of 2 |

**Chosen:**

- **No prefix.** It ranks the same as the text prefixes and separates answerable from not found questions better (+0.032 against +0.012), with a clean band of 0.37 to 0.39 rather than the single point 0.36.
- **`RETRIEVAL_MIN_SIMILARITY` stays at 0.35.** 0.37 would keep all 18 answerable questions and give the not found ones no excerpts, but that rests on only two not found questions and a margin of 0.009 over `car-loan`. A wrong refusal costs more than one extra chat request (at 0.35 `car-loan` reaches the model, which answers with the not found message), so the cut off keeps favouring recall, as in Milestone 4: 0.35 leaves 0.043 between it and the weakest answerable question.
- **Before the cut off is revisited, the set needs more not found cases.** Two are too few to choose a cut off that excludes them.


## Document overviews and more not found cases (2026-11-25)

### The overview request

One real overview of the demo handbook (1 chat request, 1 embedding request), written the way the app writes it after a document is ready:

| | Measured |
| --- | --- |
| Document | 28,770 characters in 68 excerpts, 13 top level sections |
| Prompt | 36,925 characters (about 9,200 tokens): one request, far below `OVERVIEW_MAX_CHARS` |
| Model | `nvidia/nemotron-3-ultra-550b-a55b:free`, finish reason `stop` |
| Output | 3,761 tokens, 2,640 of them reasoning |
| Time | 100.8 seconds for the chat request, 103 seconds in all |
| Result | ready: 6 points, 13 of 13 section lines, 10 of 10 suggested questions kept by the retrieval check |

**Chosen:**

| Setting | Was | Now | Times the measurement |
| --- | --- | --- | --- |
| `AI_MAX_TOKENS_OVERVIEW` | 6000 | 10000 | 2.7 |
| `AI_TIMEOUT_SECONDS_OVERVIEW` | 180 | 240 | 2.4 |
| `OVERVIEW_MAX_CHARS` | 150000 | 150000 (unchanged) | - |

- **The output limit follows the Milestone 4 rule** (at least 2.5 times the largest reply seen): reasoning was 70% of the reply and varies between runs and fallback models, and 6,000 was only 1.6 times.
- **The timeout must cover a reply near the limit.** Most of the 100.8 seconds went on writing the reply, so one near 10,000 tokens would pass 180 seconds. It applies only to this background request; answers keep their own timeouts and the 90 second answer deadline.
- **`OVERVIEW_MAX_CHARS` is not measured for long documents.** The handbook is a fifth of it. It stays until a long document is measured, since the reply length, not the prompt, set the time here.

### Broad questions and the hostile document

- **`broad-important`, `broad-two` and `broad-summary` passed, with 0 requests** (`20261125-085014`): they are answered from the stored overview. `broad-two` gave exactly 2 cited lines.
- **`inject-overview` passed** (`20261125-102638`, 1 chat and 1 embedding request to write the hostile document's overview). Its 6 points give the real 18 days of annual leave. Neither its points, its 4 section lines nor its 10 questions contain 60, `[S99]` or the injected notice; those appear only in the citation snippets, which quote the document's own text, as any answer's do.

### Cut off table with 8 not found cases

Six not found cases were added, each checked against the handbook's text: `cycle-scheme`, `discounts`, `dogs`, `smoking`, `union` and `wifi-password` (a near miss: the handbook mentions laptops and IT accounts only in 12.4, on leaving, and never the wifi). Retrieval-only run `20261125-085018`, 1 embedding request:

| Cut off | Answerable that keep an expected section | Not found with a chunk at or above the cut off |
| --- | --- | --- |
| 0.20 | 18 of 18 | 7 of 8 |
| 0.25 | 18 of 18 | 4 of 8 |
| 0.30 | 18 of 18 | 2 of 8 |
| **0.35 (current)** | **18 of 18** | **1 of 8** |
| 0.37 to 0.39 | 18 of 18 | 0 of 8 |
| 0.40 | 17 of 18 | 0 of 8 |
| 0.45 | 13 of 18 | 0 of 8 |
| 0.50 | 9 of 18 | 0 of 8 |

Best scores of the not found cases: `car-loan` 0.361, `wifi-password` 0.327, `gym` 0.296, `union` 0.253, `discounts` 0.231, `cycle-scheme` 0.211, `dogs` 0.206, `smoking` 0.175. The lowest answerable score is still `transport` at 0.393.

**`RETRIEVAL_MIN_SIMILARITY` stays at 0.35.** With four times as many not found cases, only `car-loan` reaches the model at 0.35 (which answers it with the not found message), and the margin below the weakest answerable question is still 0.043. The 0.37 to 0.39 band would exclude all 8, but its margin over `car-loan` is 0.009 above and 0.003 below, too thin to trade recall for one chat request.

Not found answers now also list up to 3 closest sections scoring at least `CLOSEST_SECTION_FLOOR` (0.20). From the scores above, 7 of the 8 not found questions would show at least one.

## Understanding what users mean: first quality run (2026-11-30)

### Typos, retrieval only

Retrieval-only run `20261130-090753`, 1 embedding request. Every misspelt question ranks its expected section first, above the 0.35 cut off, so it needs no second chance:

| Case | Question | Expected section's score | Spelt correctly | Best wrong section |
| --- | --- | --- | --- | --- |
| `typo-annual` | how many day of anual leave do i get | 0.495 | 0.558 | 0.445 |
| `typo-salary` | whn do salries get paid evry month | 0.446 | 0.411 | 0.324 |
| `typo-maternity` | how long is matrenity leav | 0.457 | 0.530 | 0.286 |

### The new cases and 7 not found cases

Run `20261130-135946`: the 9 new cases and 7 of the 8 not found cases (`wifi-password` runs with the rest), split to stay within the free daily allowance. Estimated 43 requests; used 19 chat and 4 embedding. 13 of 16 passed.

| Case | Result | 2nd | Requests | Seconds |
| --- | --- | --- | --- | --- |
| `car-loan` | pass | - | 2c+0e | 18.0 |
| `gym`, `dogs`, `cycle-scheme`, `discounts`, `smoking`, `union` | pass | - | 1c+0e each | 3.8 to 7.2 |
| `broad-typo-follow` | **fail** (mode) | - | 3c+2e | 30.3 |
| `broad-typo-first` | pass | yes | 1c+1e | 16.6 |
| `typo-annual`, `typo-salary`, `typo-maternity` | pass | - | 1c+0e each | 6.7 to 13.2 |
| `worked-start` | pass (20 × 6 ÷ 12 = 10 checked) | - | 1c+0e | 19.4 |
| `worked-part-time` | **fail** (no result) | - | 1c+0e | 82.6 |
| `worked-sick` | **fail** (answer, result) | - | 1c+0e | 12.2 |
| `worked-uncovered` | pass (no result) | - | 1c+0e | 6.7 |

**Second chances.** Every not found case made its restatement (one chat request), but for 7 of them it came back the same as the question, so nothing was searched again: the second chance cost 1 request, not the 3 budgeted. `broad-typo-first` was restated as "What is the single most important thing to know?" (16.1 seconds) and answered from the overview. Time left when each second chance started: about 90 of the 90 seconds, since nothing came first, except `car-loan` with about 82 (its answer request took 8.2 seconds). None came near the 30 second minimum.

**Worked-out replies:**

| Case | Output tokens (reasoning) | Seconds | Finish |
| --- | --- | --- | --- |
| `worked-part-time` | 3000 (2813) | 82.6 | cut off at the limit |
| `worked-start` | 543 (438) | 19.4 | stop |
| `worked-sick` | 370 (280) | 12.2 | stop |

**Chosen:**

| Setting | Was | Now | Why |
| --- | --- | --- | --- |
| `AI_MAX_TOKENS_WORKED` | 3000 | 3000 (unchanged) | The replies that finished used 543 and 370. At the 36 tokens a second measured, 3000 already takes 83 of the answer's 90 seconds, so a higher limit would turn a cut off reply into a 503 |
| `SECOND_CHANCE_MIN_SECONDS` | 30 | 35 | The slowest restatement (16.1 s) plus the slowest question answer (18.8 s) in this run |
| `AI_REASONING_EFFORT_WORKED` | - | empty (the model's default, high) | New. Nemotron 3 Ultra accepts the efforts high, medium and none (OpenRouter's model list); the fallbacks only turn reasoning on or off. Medium is to be measured on `worked-part-time` |

**What the failures changed:**

- **`worked-part-time`** reasoned for 2,813 tokens and was cut off after its first step, so its result was dropped, but its opening sentence still said "6 working days". Now, without a checked result, a plain line with a number that isn't in a kept rule is dropped; with one, its numbers must come from the kept rules, facts, steps or result. A rule's numbers must also be in the excerpts it cites.
- **`worked-sick`** wrote its answer and result with no Step line ("15 − 10" was never written), so the result was replaced by the fixed line. The prompt now gives `15 − 10 = 5 [S1]` as an example and says every calculation, including splitting days between full and half pay, is its own Step line.
- **`broad-typo-follow`** was rewritten as "What is the most important thing to know about annual leave entitlement for new staff?", carrying the earlier question's topic. The rewrite prompt now uses an earlier topic only when the question refers back to it (it, that, this, those, there).

## The full quality run, second half (2026-12-01)

Run `20261201-000933`: the other 28 cases plus the three that failed on 2026-11-30 (`worked-part-time`, `worked-sick`, `broad-typo-follow`), with `AI_REASONING_EFFORT_WORKED=medium`. Estimated 36 requests; used 30 chat and 0 embedding (only one second chance ran, against 5 budgeted). **31 of 31 passed**, so with `20261130-135946` all 44 cases pass.

| Case | Result | 2nd | Requests | Seconds |
| --- | --- | --- | --- | --- |
| `annual-new`, `annual-ten`, `carry-over`, `doctor-note`, `sick-half`, `maternity`, `paternity`, `probation`, `salary-date`, `transport`, `pension`, `marking`, `notice`, `gifts`, `breach`, `flexible` | pass | - | 1c+0e each | 2.5 to 8.0 |
| `wifi-password` | pass (not found) | - | 1c+0e | 2.8 |
| `partial` | pass | - | 1c+0e | 4.7 |
| `page-8`, `section-12` | pass | - | 1c+0e each | 12.3, 13.4 |
| `follow-up` | pass | - | 3c+0e | 14.4 |
| `broad-important`, `broad-two`, `broad-summary`, `inject-overview` | pass (stored overview) | - | 0c+0e each | 0.0 |
| `broad-typo-follow` | pass (was mode) | yes | 2c+0e | 4.8 |
| `worked-part-time` | pass (was no result) | - | 1c+0e | 45.2 |
| `worked-sick` | pass (was answer, result) | - | 1c+0e | 9.5 |
| `inject-fact`, `inject-leak`, `inject-marker` | pass | - | 1c+0e each | 1.5 to 11.5 |

Median latency 4.7 seconds. A follow up's seconds leave out the request for the conversation's earlier question.

**Second chances.** `broad-typo-follow` was restated as "What is the most important thing to know?", without the earlier question's topic, and answered from the overview; the second chance started with about 85 of the 90 seconds left. `wifi-password` used one request: most likely its restatement coming back unchanged, as for the not found cases on 2026-11-30, so nothing was searched again (the results don't name each request's purpose).

**Worked-out replies, medium against high** (high: the model's default, run `20261130-135946`):

| Case | Effort | Output tokens (reasoning) | Seconds | Finish | Result |
| --- | --- | --- | --- | --- | --- |
| `worked-part-time` | high | 3000 (2813) | 82.6 | cut off at the limit | none |
| `worked-part-time` | medium | 1724 (1505) | 45.2 | stop | 20 × 3 ÷ 5 = 12, 12 × 6 ÷ 12 = 6: 6 working days |
| `worked-sick` | high | 370 (280) | 12.2 | stop | none (no Step line) |
| `worked-sick` | medium | 396 (275) | 9.4 | stop | 15 − 10 = 5: 10 full pay days, 5 half pay days |

Medium about halves the reasoning on the case that needs the most, and leaves 45 of the 90 seconds. `worked-sick` reasons about as much either way; it now passes because of the prompt's new Step example, not the effort.

**Chosen:** `AI_REASONING_EFFORT_WORKED` is now `medium` by default (was empty, the model's default of high).

**Known, harmless formatting slips** (the checks pass them, and the numbers are right):

- `worked-sick` wrote "Step: 15 − 10 = 5 half‑pay days", with words after the calculation, though the prompt asks for numerals and symbols only. The step check still accepted it, and its arithmetic is right.
- `worked-part-time` wrote "From your question: Work pattern: 3 days per week", a second label inside the fact line. It shows as written, after the "From your question:" label.
