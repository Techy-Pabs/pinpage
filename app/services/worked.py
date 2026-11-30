"""Worked-out answers: a question about the asker's own situation ("I work
3 days a week and start on 1 March…") answered by applying the document's
rules, one checked line at a time.

situation_question decides, by rules and with no AI request, whether a
question describes the asker's situation. The model then answers with the
worked-out prompt (prompts.WORKED_PROMPT), in lines:

    One sentence answering the question. [S1]
    Rule: a rule from the document. [S1]
    From your question: a fact from the question (no marker)
    Step: 20 × 6 ÷ 12 = 10 [S1]
    Worked out from: 10 days of annual leave. [S1]
    Not covered: what the document doesn't say (no marker)

check_worked_out runs after cite(), so every marker left is valid. It:
- drops any Rule, Step or Worked out from line without a marker, and any
  Rule with a number its excerpts don't have;
- drops a From your question line with a number the asker didn't give:
  each must appear in their words, or be a whole number of months or days
  counted from a date in them (to another of their dates, or to one in a
  kept rule: "1 March" to the leave year's "31 August" is 6 months);
- checks every Step's arithmetic exactly, and drops a step that has
  numbers but no correct calculation;
- keeps the result only when there are steps, every one was kept, nothing
  is Not covered, and each number in it appears in the kept lines;
  otherwise FIXED_LINE takes its place (nothing, after a Not covered line);
- writes the "Worked out from <sections>" label itself, from the sections
  the kept rules and steps cite;
- lets no worked-out number through anywhere unless its steps passed:
  without a result, the opening sentence (and any other plain line) is
  dropped if it has a number that isn't in a kept rule, and a Not covered
  line if it has one that isn't in a kept rule or the asker's facts.
"""

import re
from dataclasses import dataclass
from datetime import date, timedelta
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
FROM_QUESTION = "From your question"
LINE_MAX_CHARS = 200

# "Given" is the earlier name of From your question, still read
_PREFIX = re.compile(
    r"^\s*(rule|from your question|given|step|worked out from|not covered)\b[^:\n]{0,80}:\s*", re.IGNORECASE
)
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


# --- Numbers the asker gave ------------------------------------------------------------------------

_NUMBER_WORDS = {
    word: index for index, word in enumerate(
        "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen "
        "fifteen sixteen seventeen eighteen nineteen twenty".split()
    )
}
_NUMBER_WORD = re.compile(rf"\b({'|'.join(_NUMBER_WORDS)})\b", re.IGNORECASE)

_MONTHS = {
    name: number for number, names in enumerate([
        ("january", "jan"), ("february", "feb"), ("march", "mar"), ("april", "apr"), ("may",),
        ("june", "jun"), ("july", "jul"), ("august", "aug"), ("september", "sept", "sep"),
        ("october", "oct"), ("november", "nov"), ("december", "dec"),
    ], start=1) for name in names
}
_MONTH = rf"({'|'.join(sorted(_MONTHS, key=len, reverse=True))})\.?"
_ORDINAL = r"(\d{1,2})(?:st|nd|rd|th)?"
_YEAR = r"(?:,?\s+(\d{4}))?"
_DAY_MONTH = re.compile(rf"\b{_ORDINAL}\s+(?:of\s+)?{_MONTH}\b{_YEAR}", re.IGNORECASE)
_MONTH_DAY = re.compile(rf"\b{_MONTH}\s+{_ORDINAL}\b{_YEAR}", re.IGNORECASE)
# A month on its own ("I start in March"); "may" only as May, since "I may" is no date
_MONTH_ONLY = re.compile(rf"\b{_MONTH}\b{_YEAR}", re.IGNORECASE)

_ANY_YEAR = 2001  # for dates written without a year: not a leap year


@dataclass(frozen=True)
class _Date:
    month: int
    day: int | None  # None: the month alone
    year: int | None

    def days(self) -> list[date]:
        """The day it means: the 1st and the last of a month written alone."""
        year = self.year or _ANY_YEAR
        if self.day is not None:
            try:
                return [date(year, self.month, self.day)]
            except ValueError:
                return []
        first = date(year, self.month, 1)
        last = (first.replace(day=28) + timedelta(days=4)).replace(day=1) - timedelta(days=1)
        return [first, last]


def _dates(text: str) -> list[_Date]:
    found: list[_Date] = []
    taken: list[tuple[int, int]] = []
    for pattern, day_group, month_group in ((_DAY_MONTH, 1, 2), (_MONTH_DAY, 2, 1)):
        for match in pattern.finditer(text):
            month = _MONTHS[match.group(month_group).lower()]
            year = int(match.group(3)) if match.group(3) else None
            found.append(_Date(month, int(match.group(day_group)), year))
            taken.append(match.span())
    for match in _MONTH_ONLY.finditer(text):
        if any(start <= match.start() < end for start, end in taken):
            continue
        if match.group(1).lower() == "may" and match.group(1) != "May":
            continue
        found.append(_Date(_MONTHS[match.group(1).lower()], None, int(match.group(2)) if match.group(2) else None))
    return found


def _complete_months(start: date, end: date) -> int:
    months = (end.year - start.year) * 12 + end.month - start.month
    return months - 1 if end.day < start.day else months


def _on_or_after(day: date, start: date) -> date | None:
    """A yearless day's next date on or after start (None for a 29 February that never comes)."""
    for year in (start.year, start.year + 1):
        try:
            candidate = day.replace(year=year)
        except ValueError:
            continue
        if candidate >= start:
            return candidate
    return None


def _counts_between(start: _Date, end: _Date) -> set[int]:
    """Whole months and days from start to end (the next time end comes round,
    if it has no year), counting the end day or not."""
    counts: set[int] = set()
    for first in start.days():
        for last in end.days():
            if end.year is None:
                last = _on_or_after(last, first)
            if last is None or last < first:
                continue
            for finish in (last, last + timedelta(days=1)):  # the end day counted, or not
                counts.add((finish - first).days)
                counts.add(_complete_months(first, finish))
    return counts


def asked_numbers(asked: str, rules: str = "") -> set[Fraction]:
    """The numbers a From your question line may use: those in the asker's
    words (written as numerals or as words up to twelve), and whole months or
    days counted from one of their dates to another, or to a date in rules."""
    numbers = _numbers(asked) | {Fraction(_NUMBER_WORDS[w.lower()]) for w in _NUMBER_WORD.findall(asked)}
    starts = _dates(asked)
    ends = starts + _dates(rules)
    for start in starts:
        for end in ends:
            if end != start:
                numbers |= {Fraction(count) for count in _counts_between(start, end)}
    return numbers


# --- Arithmetic -----------------------------------------------------------------------------------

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
    # The answer used the worked-out lines (rules, facts from the question, steps or not covered)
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


def _words_and_numerals(text: str) -> set[Fraction]:
    """The numbers in text, written as numerals or as words ("three days")."""
    return _numbers(text) | {Fraction(_NUMBER_WORDS[w.lower()]) for w in _NUMBER_WORD.findall(text)}


def check_worked_out(text: str, citations: list[dict], asked: str, sources: dict[str, str]) -> WorkedOut:
    """The answer's lines after the checks in this module's docstring.
    text has been through cite(), so every marker in it is valid; asked is
    the asker's own words (this question and their earlier ones); sources
    maps each marker to its excerpt's text."""
    by_marker = {citation["marker"]: citation for citation in citations}
    # (kind, text) in order; kind is "answer" for the opening sentence and other plain lines
    lines: list[tuple[str, str]] = []
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        prefix = _PREFIX.match(line)
        if prefix is None:
            lines.append(("answer", line))
        else:
            kind = prefix.group(1).lower()
            lines.append(("from your question" if kind == "given" else kind, line[prefix.end():].strip()))
    worked = any(kind != "answer" for kind, _ in lines)
    if not worked:
        return WorkedOut(text="\n".join(body for _, body in lines), worked=False, concluded=False)

    # A rule says only what its excerpts say: each number in it is in one of them
    rules: list[str] = []
    for kind, body in lines:
        markers = _MARKER.findall(body)
        if kind == "rule" and markers:
            in_sources = set().union(*(_words_and_numerals(sources.get(m, "")) for m in markers))
            if _numbers(body) <= in_sources:
                rules.append(body)
    allowed = asked_numbers(asked, "\n".join(rules))  # dates in kept rules count as end dates

    kept: list[tuple[str, str]] = []
    used_markers: list[str] = []
    rule_numbers: set[Fraction] = set()
    fact_numbers: set[Fraction] = set()
    step_numbers: set[Fraction] = set()
    conclusion: str | None = None
    steps = 0
    steps_ok = True
    not_covered = False
    for kind, body in lines:
        if kind == "answer":
            kept.append((kind, body))  # checked below, once it is known whether the result stands
        elif kind == "not covered":
            not_covered = True
            kept.append((kind, f"Not covered: {body[:LINE_MAX_CHARS]}"))
        elif kind == "from your question":
            fact = body[:LINE_MAX_CHARS]
            if _numbers(fact) <= allowed:  # never a number the asker didn't give
                kept.append((kind, f"{FROM_QUESTION}: {fact}"))
                fact_numbers |= _numbers(fact)
        elif kind == "rule":
            if body in rules:
                kept.append((kind, f"Rule: {body}"))
                used_markers += _MARKER.findall(body)
                rule_numbers |= _numbers(body)
        elif kind == "step":
            steps += 1
            if _HAS_MARKER.search(body) and step_checks(_MARKER.sub("", body)):
                kept.append((kind, f"Step: {body}"))
                used_markers += _MARKER.findall(body)
                step_numbers |= _numbers(body)
            else:
                steps_ok = False
        elif kind == "worked out from":
            if _HAS_MARKER.search(body):
                conclusion = body

    # A result only stands on steps that were all checked, and says nothing they don't
    concluded = (
        conclusion is not None and steps > 0 and steps_ok and not not_covered
        and _numbers(conclusion) <= rule_numbers | fact_numbers | step_numbers
    )
    # No worked-out number anywhere unless its steps passed: without a result,
    # the opening sentence may use only the kept rules' numbers
    worked_out = fact_numbers | step_numbers | _numbers(conclusion or "") if concluded else set()
    allowed_in = {
        "answer": rule_numbers | worked_out,
        "not covered": rule_numbers | fact_numbers | worked_out,
    }
    kept = [(kind, body) for kind, body in kept if kind not in allowed_in or _numbers(body) <= allowed_in[kind]]

    out = [body for _, body in kept]
    if concluded:
        out.append(f"{_label(used_markers + _MARKER.findall(conclusion), by_marker)}: {conclusion}")
    elif (steps or conclusion is not None) and not not_covered:
        out.append(FIXED_LINE)
    return WorkedOut(text="\n".join(out), worked=True, concluded=concluded)
