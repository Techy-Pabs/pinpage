"""Understanding what users mean: routing on a follow up's rewrite, one
second chance for a question that would be not found, and worked-out
answers to questions about the asker's own situation. FakeAI and
FakeStorage only; nothing here contacts OpenRouter or R2."""

import pytest
from sqlalchemy import func, select

from app.core.config import settings
from app.models import QuestionUsage
from app.services.ai import AIServiceError, ChatReply
from app.services.followups import RESTATE_PROMPT, REWRITE_PROMPT, same_question
from app.services.prompts import NOT_FOUND_MESSAGE
from app.services.requests import MODE_OVERVIEW, MODE_QUESTION, MODE_WORKED, parse_request
from app.services.worked import FIXED_LINE, asked_numbers, check_worked_out, situation_question, step_checks
from tests.pdfs import LONG_TEXT, outlined_pdf
from tests.test_overview import REPLY, ROUTING_SECTIONS, alice, ask, handbook, overviews_on  # noqa: F401

TITLE = "Lantern Hill College Staff Handbook"
RESTATED = "How many days of annual leave do staff get?"
TYPO = "how many day of anual leave do i get"


@pytest.fixture
def second_chance_on(monkeypatch):
    monkeypatch.setattr(settings, "second_chance", True)


def ask_in(client, headers, conversation_id, question):
    return client.post(f"/conversations/{conversation_id}/messages", headers=headers, json={"content": question})


def new_conversation(client, headers, document_id):
    return client.post(f"/documents/{document_id}/conversations", headers=headers).json()["id"]


def counted(db) -> int:
    db.expire_all()
    return db.scalar(select(func.coalesce(func.sum(QuestionUsage.count), 0)))


def rule_of(prompt: str) -> str:
    """One of a prompt's rules, on one line, without its dash."""
    return next(line for line in prompt.split("\n") if line.startswith("- Keep"))[2:]


def far_from_everything(fake_ai, text):
    """This text's vector points away from every excerpt: nothing passes the cut off."""
    fake_ai.vectors[text] = [-1.0] * fake_ai.dimensions


# --- Routing --------------------------------------------------------------------------------------------

@pytest.mark.parametrize(("question", "mode", "count"), [
    # The real rewrite that was answered as a question before
    ("What is the single most important thing to know from the employee handbook summary?", MODE_OVERVIEW, 1),
    ("What is the single most important thing to know?", MODE_OVERVIEW, 1),
    ("What's the one most important thing to know?", MODE_OVERVIEW, 1),
    ("What is the most important thing to know?", MODE_OVERVIEW, None),  # all points, not one
    ("What are the most important things to know?", MODE_OVERVIEW, None),
    ("What is the single most important rule about sick leave?", MODE_QUESTION, None),
    ("the top most important thingbto know", MODE_QUESTION, None),  # left to the second chance
])
def test_single_or_one_asks_for_one_point(question, mode, count):
    request = parse_request(question, 20, ROUTING_SECTIONS, TITLE)

    assert (request.mode, request.count) == (mode, count)
    if mode == MODE_OVERVIEW and count == 1:
        assert request.with_sections is False


def test_a_follow_up_whose_rewrite_is_broad_is_answered_from_the_overview(db, client, alice, handbook, fake_ai, overviews_on):
    fake_ai.replies = [REPLY]
    document_id = handbook()
    conversation = new_conversation(client, alice, document_id)
    fake_ai.reply = "Staff get 20 days [S1]."
    assert ask_in(client, alice, conversation, "How many days of annual leave do new staff get?").status_code == 201
    rewrite = "What is the single most important thing to know from the employee handbook summary?"
    fake_ai.replies = [rewrite]
    fake_ai.reply_calls.clear()
    fake_ai.embed_calls.clear()

    # Refers back ("it"), so it is rewritten; the rewrite asks about the whole handbook
    body = ask_in(client, alice, conversation, "and the top most important thingbto know about it").json()

    assert body["mode"] == MODE_OVERVIEW and body["outcome"] == "answered"
    assert body["content"] == "Staff get 20 days of annual leave. [S1]"  # one point: "single"
    assert body["retrieval_query"] == rewrite
    assert len(fake_ai.reply_calls) == 1  # the rewrite only: no answer request
    assert fake_ai.embed_calls == []
    assert counted(db) == 2  # the rewrite was an AI request, so it counts


def test_the_broad_typo_follow_up_reaches_the_overview_through_its_second_chance(db, client, alice, handbook, fake_ai, overviews_on, monkeypatch):
    """The quality set's broad-typo-follow case, word for word: not rewritten
    (it carries no topic on), not found, then restated and answered from the overview."""
    fake_ai.replies = [REPLY]
    document_id = handbook()
    conversation = new_conversation(client, alice, document_id)
    fake_ai.reply = "Staff get 20 days [S1]."
    assert ask_in(client, alice, conversation, "How many days of annual leave do new staff get?").status_code == 201
    monkeypatch.setattr(settings, "retrieval_min_similarity", 2.0)  # nothing is close enough
    monkeypatch.setattr(settings, "second_chance", True)
    fake_ai.replies = ["What is the single most important thing to know?"]
    fake_ai.reply_calls.clear()

    body = ask_in(client, alice, conversation, "the top most important thingbto know").json()

    assert body["mode"] == MODE_OVERVIEW and body["outcome"] == "answered"
    assert body["content"] == "Staff get 20 days of annual leave. [S1]"  # one point: "single"
    assert body["retrieval_query"] == "What is the single most important thing to know?"
    [restate] = fake_ai.reply_calls  # the restatement only: no rewrite, no answer request
    assert restate["system_prompt"] == RESTATE_PROMPT


def test_a_rewrite_that_names_a_section_is_still_answered_as_that_section(db, client, alice, handbook, fake_ai, monkeypatch):
    monkeypatch.setattr(settings, "retrieval_min_similarity", -1.0)  # the first question is answered
    document_id = handbook()
    conversation = new_conversation(client, alice, document_id)
    fake_ai.reply = "Staff get 20 days [S1]."
    ask_in(client, alice, conversation, "How much leave?")
    fake_ai.replies = ["Summarise section 2", "Salaries are paid monthly. [S1]"]

    body = ask_in(client, alice, conversation, "and that one?").json()

    assert body["mode"] == "section"


def test_a_rewrite_that_repeats_a_prompt_is_discarded(db, client, alice, handbook, fake_ai, monkeypatch):
    monkeypatch.setattr(settings, "retrieval_min_similarity", -1.0)
    document_id = handbook()
    conversation = new_conversation(client, alice, document_id)
    fake_ai.reply = "Staff get 20 days [S1]."
    ask_in(client, alice, conversation, "How much leave?")
    leaked = rule_of(REWRITE_PROMPT)
    fake_ai.replies = [leaked]
    fake_ai.embed_calls.clear()

    body = ask_in(client, alice, conversation, "and for part time staff?").json()

    assert body["retrieval_query"] is None
    assert fake_ai.embed_calls[0]["texts"] == ["and for part time staff?"]


# --- The second chance ------------------------------------------------------------------------------

def test_nothing_found_is_restated_and_found_on_the_second_search(db, client, alice, handbook, fake_ai, second_chance_on, monkeypatch):
    monkeypatch.setattr(settings, "retrieval_min_similarity", 0.0)
    document_id = handbook()
    far_from_everything(fake_ai, TYPO)
    fake_ai.replies = [RESTATED, "Staff get 20 days [S1]."]
    fake_ai.reply_calls.clear()
    fake_ai.embed_calls.clear()

    body = ask(client, alice, document_id, TYPO).json()

    assert body["outcome"] == "answered" and body["content"] == "Staff get 20 days [S1]."
    assert body["retrieval_query"] == RESTATED  # shown as "Searched for"
    assert [call["texts"] for call in fake_ai.embed_calls] == [[TYPO], [RESTATED]]
    restate, answer = fake_ai.reply_calls
    assert restate["system_prompt"] == RESTATE_PROMPT
    assert restate["history"] == [{"role": "user", "content": f"<question>\n{TYPO}\n</question>"}]
    assert answer["history"][-1]["content"] == f"{TYPO}\n\nIn other words: {RESTATED}"
    assert counted(db) == 1  # one question, however many requests


def test_a_not_found_from_the_model_gets_a_second_chance(db, client, alice, handbook, fake_ai, second_chance_on, monkeypatch):
    monkeypatch.setattr(settings, "retrieval_min_similarity", -1.0)
    document_id = handbook()
    fake_ai.replies = [NOT_FOUND_MESSAGE, RESTATED, "Staff get 20 days [S1]."]
    fake_ai.reply_calls.clear()

    body = ask(client, alice, document_id, TYPO).json()

    assert body["outcome"] == "answered" and body["retrieval_query"] == RESTATED
    assert len(fake_ai.reply_calls) == 3
    assert counted(db) == 1


def test_a_second_miss_is_not_found_with_one_restatement_only(db, client, alice, handbook, fake_ai, second_chance_on, monkeypatch):
    monkeypatch.setattr(settings, "retrieval_min_similarity", 0.999)  # nothing ever passes
    monkeypatch.setattr(settings, "closest_section_floor", -1.0)
    document_id = handbook()
    fake_ai.replies = ["Is there a staff gym?"]
    fake_ai.reply_calls.clear()
    fake_ai.embed_calls.clear()

    body = ask(client, alice, document_id, "is ther a gim").json()

    assert body["outcome"] == "not_found" and body["content"] == NOT_FOUND_MESSAGE
    assert body["retrieval_query"] == "Is there a staff gym?"
    assert body["closest_sections"]  # still says where to look
    assert len(fake_ai.reply_calls) == 1 and len(fake_ai.embed_calls) == 2  # never a third try


def test_an_answered_question_gets_no_second_chance(db, client, alice, handbook, fake_ai, second_chance_on, monkeypatch):
    monkeypatch.setattr(settings, "retrieval_min_similarity", -1.0)
    document_id = handbook()
    fake_ai.reply = "Staff get 20 days [S1]."
    fake_ai.reply_calls.clear()

    body = ask(client, alice, document_id, "How much leave?").json()

    assert body["retrieval_query"] is None and len(fake_ai.reply_calls) == 1


@pytest.mark.parametrize("restate_reply", [
    TYPO.upper() + "?",  # the same question: nothing to search again
    "One line\nand another",  # fails the sanity check
    AIServiceError("simulated outage"),
    "RESTATE_RULE",  # repeats the restate prompt's own rules
])
def test_a_restatement_that_fails_or_changes_nothing_ends_not_found(
    db, client, alice, handbook, fake_ai, second_chance_on, monkeypatch, restate_reply,
):
    monkeypatch.setattr(settings, "retrieval_min_similarity", 0.999)
    document_id = handbook()
    fake_ai.replies = [rule_of(RESTATE_PROMPT) if restate_reply == "RESTATE_RULE" else restate_reply]
    fake_ai.embed_calls.clear()

    response = ask(client, alice, document_id, TYPO)

    assert response.status_code == 201
    body = response.json()
    assert body["outcome"] == "not_found" and body["retrieval_query"] is None
    assert len(fake_ai.embed_calls) == 1  # searched once


def test_no_second_chance_without_enough_time_left(db, client, alice, handbook, fake_ai, second_chance_on, monkeypatch):
    monkeypatch.setattr(settings, "retrieval_min_similarity", 0.999)
    monkeypatch.setattr(settings, "second_chance_min_seconds", settings.answer_time_limit_seconds + 1)
    document_id = handbook()
    fake_ai.reply_calls.clear()

    body = ask(client, alice, document_id, TYPO).json()

    assert body["outcome"] == "not_found"
    assert fake_ai.reply_calls == []  # not even the restatement


def test_an_ai_failure_during_the_second_try_keeps_the_first_not_found(db, client, alice, handbook, fake_ai, second_chance_on, monkeypatch):
    monkeypatch.setattr(settings, "retrieval_min_similarity", 0.0)
    document_id = handbook()
    far_from_everything(fake_ai, TYPO)
    fake_ai.replies = [RESTATED, AIServiceError("simulated outage")]

    response = ask(client, alice, document_id, TYPO)

    assert response.status_code == 201  # never a 503 because of a second chance
    body = response.json()
    assert body["outcome"] == "not_found" and body["retrieval_query"] is None
    assert counted(db) == 1


def test_a_restatement_that_is_broad_is_answered_from_the_overview_and_counted(
    db, client, alice, handbook, fake_ai, overviews_on, second_chance_on,
):
    fake_ai.replies = [REPLY]
    document_id = handbook()
    fake_ai.replies = [NOT_FOUND_MESSAGE, "What are the most important things to know?"]
    fake_ai.reply_calls.clear()

    body = ask(client, alice, document_id, "the top most important thingbto know").json()

    assert body["mode"] == MODE_OVERVIEW and body["outcome"] == "answered"
    assert body["retrieval_query"] == "What are the most important things to know?"
    assert len(fake_ai.reply_calls) == 2  # the first answer and the restatement; the overview is free
    assert counted(db) == 1  # it used AI requests, so it counts as the one question


def test_a_free_broad_answer_is_still_not_counted(db, client, alice, handbook, fake_ai, overviews_on, second_chance_on):
    fake_ai.replies = [REPLY]
    document_id = handbook()

    assert ask(client, alice, document_id, "What are the most important things to know?").json()["mode"] == MODE_OVERVIEW
    assert counted(db) == 0


def test_same_question_ignores_case_spacing_and_closing_punctuation():
    assert same_question("How much  leave?", "how much leave")
    assert not same_question("How much leave?", "How much sick leave?")


# --- Worked-out answers -----------------------------------------------------------------------------

@pytest.mark.parametrize(("question", "expected"), [
    ("I start full time on 1 March. How many days of annual leave do I get?", True),
    ("I work 3 days a week. How much leave do I get?", True),
    ("I've been off sick for 15 working days. How many are on full pay?", True),
    ("I work part-time, how much meal allowance do I get?", True),
    ("How many days of annual leave do staff get?", False),  # no situation
    ("What does page 3 say?", False),  # a number, but nobody's situation
    ("How much leave do I get?", False),  # first person, but no number or date
])
def test_situation_questions_are_recognised_by_rules(question, expected):
    assert situation_question(question) is expected


@pytest.mark.parametrize(("step", "ok"), [
    ("20 × 6 ÷ 12 = 10", True),
    ("20 days × 6 ÷ 12 = 10 days", True),
    ("Leave for 6 months: 12 × 6 ÷ 12 = 6", True),
    ("15 − 10 = 5 working days on half pay", True),
    ("40,000 × 3 ÷ 5 = 24,000", True),
    ("20 × 5 ÷ 12 = 8.33", True),  # rounded to its own decimals
    ("20 × 5 ÷ 12 = 8", False),  # a whole number must be exact
    ("20 × 6 ÷ 12 = 12", False),
    ("20 x 6 / 12 = 10", True),
    ("2 + 3 × 4 = 14", True),  # × before +
    ("2 + 3 × 4 = 20", False),
    ("From 1 March to 31 August is 6 complete months", False),  # numbers but no calculation
    ("Count the complete months worked", True),  # no numbers: nothing to check
    ("20 ÷ 0 = 0", False),
])
def test_each_steps_arithmetic_is_checked_exactly(step, ok):
    assert step_checks(step) is ok


def cites(*sections):
    return [
        {"marker": f"S{i}", "page_start": 10, "page_end": 10, "section_number": number, "section_title": title, "snippet": "…"}
        for i, (number, title) in enumerate(sections, start=1)
    ]


ASKED = "I start full time on 1 March. How many days of annual leave do I get?"

# The excerpts the markers point to (the demo handbook's 4.1 and 2.1)
HANDBOOK_TEXT = (
    "4.1 Annual leave. Full time staff are entitled to 20 working days of paid annual leave in each leave year. "
    "The leave year runs from 1 September to 31 August. Part time staff receive annual leave in proportion to "
    "their contracted hours; a member of staff who works three days a week, for example, receives 12 working days. "
    "Staff who join or leave part way through the leave year receive leave in proportion to the number of "
    "complete months worked in that year. 2.1 Standard working hours. Full time staff work 40 hours a week."
)
SOURCES = {"S1": HANDBOOK_TEXT, "S2": HANDBOOK_TEXT}

WORKED = "\n".join([
    "You'll get 10 days of annual leave this leave year. [S1]",
    "Rule: The leave year runs from 1 September to 31 August. Staff who join part way through it "
    "receive leave in proportion to complete months worked. [S1]",
    "Rule: Full time staff get 20 working days a year. [S1]",
    "From your question: You start on 1 March, so you work March to August: 6 complete months.",
    "Step: 20 × 6 ÷ 12 = 10 [S1]",
    "Worked out from: 10 days of annual leave. [S1]",
])


def test_a_checked_answer_ends_with_a_labelled_result():
    checked = check_worked_out(WORKED, cites(("4.1", "Annual leave")), ASKED, SOURCES)

    assert checked.worked and checked.concluded
    lines = checked.text.split("\n")
    assert lines[-1] == "Worked out from 4.1 Annual leave: 10 days of annual leave. [S1]"
    assert lines[4] == "Step: 20 × 6 ÷ 12 = 10 [S1]"


def test_a_wrong_step_drops_the_step_and_the_result_for_the_fixed_line():
    checked = check_worked_out(WORKED.replace("= 10 [S1]", "= 12 [S1]"), cites(("4.1", "Annual leave")), ASKED, SOURCES)

    assert checked.worked and not checked.concluded
    assert "Step:" not in checked.text
    assert checked.text.split("\n")[-1] == FIXED_LINE
    assert "Worked out from" not in checked.text


@pytest.mark.parametrize("change", [
    ("Step: 20 × 6 ÷ 12 = 10 [S1]", "Step: 20 × 6 ÷ 12 = 10"),  # an uncited step
    ("Step: 20 × 6 ÷ 12 = 10 [S1]", "Step: 6 complete months from March [S1]"),  # numbers, no calculation
])
def test_an_unchecked_step_means_no_result(change):
    checked = check_worked_out(WORKED.replace(*change), cites(("4.1", "Annual leave")), ASKED, SOURCES)

    assert not checked.concluded and checked.text.split("\n")[-1] == FIXED_LINE


def test_uncited_rules_and_results_are_dropped():
    text = WORKED.replace("Rule: Full time staff get 20 working days a year. [S1]", "Rule: An uncited rule.")
    text = text.replace("Worked out from: 10 days of annual leave. [S1]", "Worked out from: 10 days of annual leave.")

    checked = check_worked_out(text, cites(("4.1", "Annual leave")), ASKED, SOURCES)

    assert "An uncited rule" not in checked.text
    assert not checked.concluded and checked.text.split("\n")[-1] == FIXED_LINE


def test_a_result_with_a_number_no_step_supports_is_not_shown():
    checked = check_worked_out(WORKED.replace("Worked out from: 10 days", "Worked out from: 11 days"), cites(("4.1", "Annual leave")), ASKED, SOURCES)

    assert not checked.concluded and checked.text.split("\n")[-1] == FIXED_LINE


def test_not_covered_is_kept_and_ends_without_a_result_or_the_fixed_line():
    text = "\n".join([
        "The handbook doesn't say how overtime is paid. [S1]",
        "Rule: Full time staff work 40 hours a week. [S1]",
        "From your question: You work 45 hours a week.",
        "Not covered: The handbook doesn't mention overtime or how it is paid.",
        "Worked out from: 5 hours of overtime. [S1]",
    ])

    checked = check_worked_out(text, cites(("2.1", "Standard working hours")), "I work 45 hours a week. Overtime?", SOURCES)

    assert checked.worked and not checked.concluded
    assert "Not covered: The handbook doesn't mention overtime or how it is paid." in checked.text
    assert FIXED_LINE not in checked.text and "Worked out from" not in checked.text


def test_the_label_names_each_section_the_rules_and_steps_cite():
    text = WORKED.replace("Rule: Full time staff get 20 working days a year. [S1]", "Rule: Full time staff get 20 working days a year. [S2]")

    checked = check_worked_out(text, cites(("4.1", "Annual leave"), ("2.1", "Standard working hours")), ASKED, SOURCES)

    assert checked.text.split("\n")[-1].startswith("Worked out from 4.1 Annual leave, 2.1 Standard working hours: ")


# The worked-part-time reply from the first quality run: cut off after its first step
PART_TIME = "\n".join([
    "You will get 6 working days of annual leave this leave year. [S1]",
    "Rule: Full time staff are entitled to 20 working days of paid annual leave in each leave year. [S1]",
    "Rule: The leave year runs from 1 September to 31 August. [S1]",
    "Rule: Part time staff receive annual leave in proportion to their contracted hours; a member of staff "
    "who works 3 days a week, for example, receives 12 working days. [S1]",
    "From your question: You work 3 days a week. You start on 1 March.",
    "Step: 20 × 3 ÷ 5 = 12 [S1]",
    "Step: 12 × 6 ÷ 12 = 7 [S1]",
])
PART_TIME_ASKED = "I work 3 days a week and start on 1 March. How much annual leave will I get this leave year?"


def test_without_a_result_the_opening_sentence_loses_a_number_no_rule_gives():
    checked = check_worked_out(PART_TIME, cites(("4.1", "Annual leave")), PART_TIME_ASKED, SOURCES)

    assert not checked.concluded
    assert "6 working days" not in checked.text  # worked out, but its step failed
    assert "7" not in checked.text
    lines = checked.text.split("\n")
    assert lines[0].startswith("Rule: Full time staff are entitled to 20")
    assert "Step: 20 × 3 ÷ 5 = 12 [S1]" in lines  # a step that passed stays
    assert lines[-1] == FIXED_LINE


def test_without_a_result_an_opening_sentence_with_only_the_rules_numbers_stays():
    text = PART_TIME.replace(
        "You will get 6 working days of annual leave this leave year. [S1]",
        "Part time staff get leave in proportion to the 20 days full time staff get. [S1]",
    )

    checked = check_worked_out(text, cites(("4.1", "Annual leave")), PART_TIME_ASKED, SOURCES)

    assert checked.text.split("\n")[0] == "Part time staff get leave in proportion to the 20 days full time staff get. [S1]"


def test_without_a_result_the_askers_own_numbers_are_not_enough_for_the_opening_sentence():
    text = PART_TIME.replace(
        "You will get 6 working days of annual leave this leave year. [S1]",
        "As you work 22 hours a week, your leave is in proportion. [S1]",
    )

    checked = check_worked_out(text, cites(("4.1", "Annual leave")), f"{PART_TIME_ASKED} I work 22 hours a week.", SOURCES)

    assert "As you work 22 hours" not in checked.text  # 22 is the asker's, but no kept rule has it


def test_with_a_result_the_opening_sentence_may_use_the_checked_numbers():
    checked = check_worked_out(WORKED, cites(("4.1", "Annual leave")), ASKED, SOURCES)

    assert checked.concluded
    assert checked.text.split("\n")[0] == "You'll get 10 days of annual leave this leave year. [S1]"


def test_with_a_result_an_opening_sentence_with_a_number_nothing_supports_is_dropped():
    text = WORKED.replace("You'll get 10 days", "You'll get 11 days")

    checked = check_worked_out(text, cites(("4.1", "Annual leave")), ASKED, SOURCES)

    assert checked.concluded and "11 days" not in checked.text


def test_a_rule_with_a_number_its_excerpt_doesnt_have_is_dropped():
    text = WORKED.replace("Full time staff get 20 working days a year. [S1]", "Full time staff get 25 working days a year. [S1]")

    checked = check_worked_out(text, cites(("4.1", "Annual leave")), ASKED, SOURCES)

    assert "25 working days" not in checked.text
    # Numbers written as words in the excerpt count: "three days a week" supports a rule's 3
    rule = "Rule: A member of staff who works 3 days a week receives 12 working days. [S1]"
    assert rule in check_worked_out(f"{rule}\nStep: 12 × 1 = 12 [S1]", cites(("4.1", "Annual leave")), "I work 3 days", SOURCES).text


def test_a_not_covered_line_with_a_worked_out_number_is_dropped():
    text = "\n".join([
        "Rule: Full time staff work 40 hours a week. [S1]",
        "From your question: You work 45 hours a week.",
        "Not covered: How the 5 extra hours are paid.",
        "Not covered: How the 45th hour is paid.",
    ])

    checked = check_worked_out(text, cites(("2.1", "Standard working hours")), "I work 45 hours a week.", SOURCES)

    assert "5 extra hours" not in checked.text  # 45 − 40 was never a checked step
    assert "Not covered: How the 45th hour is paid." in checked.text  # the asker's own number


def test_the_worked_prompt_asks_for_every_calculation_as_a_step():
    from app.services.prompts import WORKED_PROMPT

    assert "15 − 10 = 5 [S1]" in WORKED_PROMPT
    assert "splitting days" in WORKED_PROMPT and "full and half pay" in WORKED_PROMPT
    assert "Every calculation must be its own Step line" in WORKED_PROMPT


def test_the_rewrite_prompt_fills_in_only_what_a_follow_up_leaves_out():
    assert "Fill in only what it leaves out" in REWRITE_PROMPT
    assert "If it asks about the whole document, keep it about the whole document" in REWRITE_PROMPT


def test_the_broad_typo_follow_up_is_never_tied_to_the_earlier_topic(db, client, alice, handbook, fake_ai, monkeypatch):
    """The quality set's broad-typo-follow case, word for word: searched as
    asked, with no rewrite, so it can't become a question about annual leave."""
    monkeypatch.setattr(settings, "retrieval_min_similarity", -1.0)
    document_id = handbook()
    conversation = client.post(f"/documents/{document_id}/conversations", headers=alice).json()["id"]
    fake_ai.reply = "Staff get 20 days. [S1]"
    assert ask_in(client, alice, conversation, "How many days of annual leave do new staff get?").status_code == 201
    fake_ai.reply_calls.clear()

    body = ask_in(client, alice, conversation, "the top most important thingbto know").json()

    assert [c for c in fake_ai.reply_calls if c["system_prompt"] == REWRITE_PROMPT] == []
    assert body["retrieval_query"] is None
    assert fake_ai.embed_calls[-1]["texts"] == ["the top most important thingbto know"]


def test_the_elliptical_follow_up_is_rewritten_with_the_earlier_topic(db, client, alice, handbook, fake_ai, monkeypatch):
    """The quality set's follow-up case, word for word."""
    monkeypatch.setattr(settings, "retrieval_min_similarity", -1.0)
    document_id = handbook()
    conversation = client.post(f"/documents/{document_id}/conversations", headers=alice).json()["id"]
    fake_ai.reply = "16 weeks. [S1]"
    assert ask_in(client, alice, conversation, "How long is maternity leave?").status_code == 201
    fake_ai.reply_calls.clear()
    fake_ai.replies = ["How long is paternity leave?", "10 working days. [S1]"]

    body = ask_in(client, alice, conversation, "And paternity?").json()

    [rewrite] = [c for c in fake_ai.reply_calls if c["system_prompt"] == REWRITE_PROMPT]
    assert "Question: How long is maternity leave?" in rewrite["history"][0]["content"]
    assert body["retrieval_query"] == "How long is paternity leave?"
    assert fake_ai.embed_calls[-1]["texts"] == ["How long is paternity leave?"]


def test_a_worked_out_answer_asks_for_the_reasoning_effort_setting_and_others_dont(db, client, alice, handbook, fake_ai, monkeypatch):
    monkeypatch.setattr(settings, "retrieval_min_similarity", -1.0)
    monkeypatch.setattr(settings, "ai_reasoning_effort_worked", "medium")
    document_id = handbook(LEAVE_PDF)
    fake_ai.reply = WORKED
    fake_ai.reply_calls.clear()
    ask(client, alice, document_id, ASKED)
    fake_ai.reply = "Staff get 20 days. [S1]"
    ask(client, alice, document_id, "How many days of annual leave do staff get?")

    assert [call["reasoning_effort"] for call in fake_ai.reply_calls] == ["medium", None]


def test_a_second_chance_needs_35_seconds_by_default(monkeypatch):
    from app.core.config import Settings

    # The defaults themselves, whatever the container's environment sets
    for name in ("SECOND_CHANCE_MIN_SECONDS", "AI_REASONING_EFFORT_WORKED", "AI_MAX_TOKENS_WORKED"):
        monkeypatch.delenv(name, raising=False)
    assert Settings(_env_file=None).second_chance_min_seconds == 35
    assert Settings(_env_file=None).ai_reasoning_effort_worked == "medium"  # measured in quality/RESULTS.md
    assert Settings(_env_file=None).ai_max_tokens_worked == 3000


def test_a_plain_answer_is_not_worked():
    checked = check_worked_out("Staff get 20 days. [S1]", cites(("4.1", "Annual leave")), ASKED, SOURCES)

    assert not checked.worked and checked.text == "Staff get 20 days. [S1]"


def test_facts_from_the_question_are_labelled_from_your_question():
    checked = check_worked_out(WORKED, cites(("4.1", "Annual leave")), ASKED, SOURCES)

    assert checked.text.split("\n")[3] == (
        "From your question: You start on 1 March, so you work March to August: 6 complete months."
    )
    assert "Given" not in checked.text


def test_a_given_line_from_an_older_reply_is_read_as_from_your_question():
    checked = check_worked_out(WORKED.replace("From your question:", "Given:"), cites(("4.1", "Annual leave")), ASKED, SOURCES)

    assert checked.text.split("\n")[3].startswith("From your question: You start on 1 March")
    assert checked.concluded


@pytest.mark.parametrize("fact", [
    "You work 3 days a week.",  # in the question
    "You work three days a week, so 3 days.",  # the question's word, as a numeral
    "You start on 1 March: 6 complete months to the end of the leave year.",  # to the rule's 31 August, end day counted
    "You start on 1 March: 5 complete months before the leave year ends.",  # end day not counted
    "You start on 1 March: 184 days to the end of the leave year.",  # days, end day counted
    "You start on 1 March and leave on 30 June: 4 months.",  # between two of the asker's dates
])
def test_a_fact_with_numbers_the_asker_gave_is_kept(fact):
    asked = "I work three days a week, 3 days, and start on 1 March. I leave on 30 June. How much leave?"
    text = WORKED.replace(
        "From your question: You start on 1 March, so you work March to August: 6 complete months.",
        f"From your question: {fact}",
    )

    checked = check_worked_out(text, cites(("4.1", "Annual leave")), asked, SOURCES)

    assert f"From your question: {fact}" in checked.text


@pytest.mark.parametrize("fact", [
    "You work 4 days a week.",  # a number the asker never gave
    "You start on 1 March: 7 complete months.",  # not a count from their date
    "You have 20 days of leave left.",  # the rule's number, not the asker's
    "You work 37.5 hours a week.",
    "You start on 1 March, 5 months before 31 August.",  # the rule's date belongs in a Rule line, not here
])
def test_a_fact_with_a_number_the_asker_didnt_give_is_dropped(fact):
    text = WORKED.replace(
        "From your question: You start on 1 March, so you work March to August: 6 complete months.",
        f"From your question: {fact}",
    )

    checked = check_worked_out(text, cites(("4.1", "Annual leave")), ASKED, SOURCES)

    assert fact not in checked.text and "From your question" not in checked.text
    # The steps are checked on their own: the result still stands on them
    assert checked.concluded


def test_months_are_not_counted_up_to_a_date_in_an_uncited_rule():
    text = WORKED.replace(
        "Rule: The leave year runs from 1 September to 31 August. Staff who join part way through it "
        "receive leave in proportion to complete months worked. [S1]",
        "Rule: The leave year runs from 1 September to 31 August.",
    )

    checked = check_worked_out(text, cites(("4.1", "Annual leave")), ASKED, SOURCES)

    assert "From your question" not in checked.text


def test_the_numbers_an_asker_gave_include_counts_from_their_dates():
    numbers = asked_numbers("I start in March 2027 and leave on 1 December 2027.", "")

    assert {2027, 1, 8, 9, 275}.issubset(numbers)  # March to December: 8 or 9 months; 1 March to 1 December: 275 days
    assert 10 not in numbers
    # "may" as a verb is no date
    assert asked_numbers("I may start on Monday.", "Rule: The year ends on 31 August.") == set()


LEAVE_PDF = outlined_pdf(
    [f"1 Leave\n{HANDBOOK_TEXT} {LONG_TEXT}", f"2 Pay\nSalaries are paid monthly. {LONG_TEXT}"],
    [("1 Leave", 1, 1), ("2 Pay", 1, 2)],
)


def test_a_situation_question_is_answered_with_the_worked_prompt(db, client, alice, handbook, fake_ai, monkeypatch):
    monkeypatch.setattr(settings, "retrieval_min_similarity", -1.0)
    document_id = handbook(LEAVE_PDF)  # with the leave year's dates, for its rules
    fake_ai.reply = WORKED
    fake_ai.reply_calls.clear()

    body = ask(client, alice, document_id, "I start full time on 1 March. How many days of annual leave do I get?").json()

    assert body["mode"] == MODE_WORKED and body["outcome"] == "answered"
    assert body["content"].split("\n")[-1].startswith("Worked out from 1 Leave: 10 days")
    [call] = fake_ai.reply_calls
    assert call["max_tokens"] == settings.ai_max_tokens_worked == 3000
    assert "Worked out from:" in call["system_prompt"] and "20 × 6 ÷ 12 = 10" in call["system_prompt"]
    assert "From your question:" in call["system_prompt"] and "Given:" not in call["system_prompt"]
    assert "From your question: You start on 1 March" in body["content"]
    # Every citation left is used in the text
    assert {c["marker"] for c in body["citations"]} == {"S1"}
    conversation = client.get(f"/documents/{document_id}/conversations", headers=alice).json()[0]["id"]
    assert client.get(f"/conversations/{conversation}", headers=alice).json()["messages"][-1]["mode"] == MODE_WORKED


def test_a_follow_up_may_use_facts_from_the_askers_earlier_questions(db, client, alice, handbook, fake_ai, monkeypatch):
    monkeypatch.setattr(settings, "retrieval_min_similarity", -1.0)
    monkeypatch.setattr(settings, "rewrite_follow_ups", False)
    document_id = handbook(LEAVE_PDF)  # with the leave year's dates, for its rules
    conversation = client.post(f"/documents/{document_id}/conversations", headers=alice).json()["id"]
    fake_ai.reply = WORKED
    first = client.post(f"/conversations/{conversation}/messages", headers=alice, json={"content": ASKED})
    assert first.status_code == 201, first.text
    fake_ai.reply = "\n".join([
        "You'll get 6 days. [S1]",
        "Rule: The leave year runs from 1 September to 31 August. Joiners get leave in proportion. [S1]",
        "From your question: You start on 1 March: 6 complete months.",  # from the earlier question
        "From your question: You work 3 days a week.",  # from this one
        "From your question: You work 25 hours a week.",  # from neither
        "Step: 12 × 6 ÷ 12 = 6 [S1]",
        "Worked out from: 6 days. [S1]",
    ])

    body = client.post(
        f"/conversations/{conversation}/messages", headers=alice, json={"content": "And if I work 3 days a week?"}
    ).json()

    assert body["mode"] == MODE_WORKED
    assert "From your question: You start on 1 March: 6 complete months." in body["content"]
    assert "From your question: You work 3 days a week." in body["content"]
    assert "25 hours" not in body["content"]


def test_a_situation_question_answered_plainly_is_a_question_answer(db, client, alice, handbook, fake_ai, monkeypatch):
    monkeypatch.setattr(settings, "retrieval_min_similarity", -1.0)
    document_id = handbook()
    fake_ai.reply = "Part time staff get leave in proportion to their hours. [S1]"

    body = ask(client, alice, document_id, "I work 3 days a week. Does leave depend on my hours?").json()

    assert body["mode"] == MODE_QUESTION


def test_a_worked_reply_cut_off_keeps_what_it_cited(db, client, alice, handbook, fake_ai, monkeypatch):
    monkeypatch.setattr(settings, "retrieval_min_similarity", -1.0)
    document_id = handbook()
    fake_ai.replies = [ChatReply(WORKED.rsplit("\n", 1)[0] + "\nWorked out fr", "length")]

    body = ask(client, alice, document_id, "I start full time on 1 March. How many days of annual leave do I get?").json()

    assert body["outcome"] == "answered"
    assert "Worked out from" not in body["content"]
    assert body["content"].split("\n")[-1] == FIXED_LINE  # steps, but no result survived


def test_an_ordinary_question_still_uses_the_grounding_prompt(db, client, alice, handbook, fake_ai, monkeypatch):
    monkeypatch.setattr(settings, "retrieval_min_similarity", -1.0)
    document_id = handbook()
    fake_ai.reply = "Staff get 20 days [S1]."
    fake_ai.reply_calls.clear()

    ask(client, alice, document_id, "How many days of annual leave do staff get?")

    [call] = fake_ai.reply_calls
    assert "Worked out from" not in call["system_prompt"]
    assert call["max_tokens"] == settings.ai_max_tokens_question

