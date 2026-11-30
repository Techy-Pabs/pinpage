"""Worked-out answers: a question about the asker's own situation ("I work
3 days a week and start on 1 March…") answered by applying the document's
rules, one checked line at a time.

situation_question decides, by rules and with no AI request, whether a
question describes the asker's situation. The model then answers with the
worked-out prompt (prompts.WORKED_PROMPT), in lines:

    One sentence answering the question. [S1]
    Rule: a rule from the document. [S1]
    Given: a fact from the question (no marker)
    Step: 20 × 6 ÷ 12 = 10 [S1]
    Worked out from: 10 days of annual leave. [S1]
    Not covered: what the document doesn't say (no marker)

check_worked_out runs after cite(), so every marker left is valid. It:
- drops any Rule, Step or Worked out from line without a marker;
- checks every Step's arithmetic exactly, and drops a step that has
  numbers but no correct calculation;
- keeps the result only when there are steps, every one was kept, nothing
  is Not covered, and each number in it appears in the kept lines;
  otherwise FIXED_LINE takes its place (nothing, after a Not covered line);
- writes the "Worked out from <sections>" label itself, from the sections
  the kept rules and steps cite.
"""

import re
from dataclasses import dataclass
from fractions import Fraction

# The asker speaks of themselves...
_FIRST_PERSON = re.compile(r"\b(?:i|i'm|im|i've|ive|i'd|i'll|my|me)\b", re.IGNORECASE)
# ...and gives a number, a date or a duration
_SITUATION = re.compile(
    r"\d|\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|half|"
    r"january|february|march|april|may|june|july|august|september|october|november|december|"
    r"part[- ]time|full[- ]time)\b",
    re.IGNORECASE,
)

FIXED_LINE = "Pinpage couldn't check every step, so there's no worked-out total."
GIVEN_MAX_CHARS = 200

_PREFIX = re.compile(r"^\s*(rule|given|step|worked out from|not covered)\b[^:\n]{0,80}:\s*", re.IGNORECASE)
_HAS_MARKER = re.compile(r"\[S\d+\]")
_MARKER = re.compile(r"\[(S\d+)\]")

# Arithmetic: numbers (maybe with units after them) joined by operators, then "=" and more
_NUM = r"\d+(?:,\d{3})*(?:\.\d+)?"
_UNIT = r"(?:\s+(?!x\b)[A-Za-z%']+){0,3}"
_OP = r"\s*(?:[×*÷/+\-−–]|\bx\b)\s*"
_EXPR = rf"{_NUM}{_UNIT}(?:{_OP}{_NUM}{_UNIT})*"
_EQUATION = re.compile(rf"{_EXPR}(?:\s*=\s*{_EXPR})+")
_TOKEN = re.compile(rf"{_NUM}|[×*÷/+\-−–]|\bx\b")
_NUMBER = re.compile(_NUM)


def situation_question(question: str) -> bool:
    """True if the question describes the asker's own situation with a number,
    a date or a duration: "I work 3 days a week…", "I start on 1 March…"."""
    return bool(_FIRST_PERSON.search(question) and _SITUATION.search(question))


def _value(token: str) -> Fraction:
    return Fraction(token.replace(",", ""))


def _evaluate(expression: str) -> Fraction | None:
    """The value of "20 days × 6 ÷ 12", with × and ÷ before + and −; None if
    it isn't numbers joined by operators."""
    tokens = _TOKEN.findall(expression)
    if not tokens or len(tokens) % 2 == 0:
        return None
    numbers, operators = tokens[0::2], tokens[1::2]
    if any(not _NUMBER.fullmatch(n) for n in numbers) or any(_NUMBER.fullmatch(o) for o in operators):
        return None
    terms: list[Fraction] = [_value(numbers[0])]
    signs: list[int] = [1]
    for operator, number in zip(operators, numbers[1:]):
        value = _value(number)
        if operator in "×*x":
            terms[-1] *= value
        elif operator in "÷/":
            if value == 0:
                return None
            terms[-1] /= value
        else:
            terms.append(value)
            signs.append(1 if operator == "+" else -1)
    return sum(sign * term for sign, term in zip(signs, terms))


def _close_enough(expected: Fraction, written: str) -> bool:
    """A whole number must be exact (the document says nothing about
    rounding); a decimal may be the value rounded to its own places."""
    if "." not in written:
        return expected == _value(written)
    decimals = len(written.split(".")[1])
    return abs(expected - _value(written)) * 10**decimals <= Fraction(1, 2)


def step_checks(text: str) -> bool:
    """True if a step's arithmetic is right: every calculation in it is
    correct, and a step with numbers has at least one. A step without numbers
    has nothing to check."""
    if not _NUMBER.search(text):
        return True
    equations = [m.group(0) for m in _EQUATION.finditer(text)]
    checked = 0
    for equation in equations:
        sides = [side.strip() for side in equation.split("=")]
        values = [_evaluate(side) for side in sides]
        if any(value is None for value in values):
            return False
        if all(len(_TOKEN.findall(side)) == 1 for side in sides):
            continue  # "6 = 6": nothing calculated
        for side, value in zip(sides[1:], values[1:]):
            written = _NUMBER.findall(side)
            if len(_TOKEN.findall(side)) == 1 and not _close_enough(values[0], written[0]):
                return False
            if len(_TOKEN.findall(side)) > 1 and value != values[0]:
                return False
        checked += 1
    return checked > 0


@dataclass
class WorkedOut:
    text: str
    # The answer used the worked-out lines (rules, steps, givens or not covered)
    worked: bool
    # A Worked out from line survived every check
    concluded: bool


def _numbers(text: str) -> set[Fraction]:
    return {_value(n) for n in _NUMBER.findall(_MARKER.sub("", text))}


def _label(markers: list[str], citations: dict[str, dict]) -> str:
    names: list[str] = []
    for marker in markers:
        citation = citations.get(marker)
        if citation is None:
            continue
        name = " ".join(part for part in (citation.get("section_number"), citation.get("section_title")) if part)
        if name and name not in names:
            names.append(name)
    return "Worked out from " + (", ".join(names) if names else "the document")


def check_worked_out(text: str, citations: list[dict]) -> WorkedOut:
    """The answer's lines after the checks in this module's docstring.
    text has been through cite(), so every marker in it is valid."""
    by_marker = {citation["marker"]: citation for citation in citations}
    kept: list[str] = []
    used_markers: list[str] = []
    known_numbers: set[Fraction] = set()
    conclusion: str | None = None
    worked = False
    steps = 0
    steps_ok = True
    not_covered = False

    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        prefix = _PREFIX.match(line)
        if prefix is None:
            kept.append(line)  # the opening sentence, or anything else: cited as usual
            continue
        kind = prefix.group(1).lower()
        body = line[prefix.end():].strip()
        cited = bool(_HAS_MARKER.search(body))
        worked = True
        if kind == "not covered":
            not_covered = True
            kept.append(f"Not covered: {body[:GIVEN_MAX_CHARS]}")
        elif kind == "given":
            kept.append(f"Given: {body[:GIVEN_MAX_CHARS]}")
            known_numbers |= _numbers(body)
        elif kind == "rule":
            if cited:
                kept.append(f"Rule: {body}")
                used_markers += _MARKER.findall(body)
                known_numbers |= _numbers(body)
        elif kind == "step":
            steps += 1
            if cited and step_checks(_MARKER.sub("", body)):
                kept.append(f"Step: {body}")
                used_markers += _MARKER.findall(body)
                known_numbers |= _numbers(body)
            else:
                steps_ok = False
        elif kind == "worked out from":
            if cited:
                conclusion = body

    # A result only stands on steps that were all checked, and says nothing they don't
    concluded = (
        conclusion is not None and steps > 0 and steps_ok and not not_covered
        and _numbers(conclusion) <= known_numbers
    )
    if concluded:
        kept.append(f"{_label(used_markers + _MARKER.findall(conclusion), by_marker)}: {conclusion}")
    elif (steps or conclusion is not None) and not not_covered:
        kept.append(FIXED_LINE)
    return WorkedOut(text="\n".join(kept), worked=worked, concluded=concluded)
