import { describe, expect, it } from "vitest";
import {
  answerLines,
  groupLabel,
  groupSections,
  markGroups,
  markLabel,
  pageMark,
  sectionMark,
  suggestions,
  summariseRequest,
  UNCHECKED_LINE,
  waitLabel,
  workedLines,
} from "./answer";
import type { Citation, Section } from "./api";

function cite(marker: string, changes: Partial<Citation> = {}): Citation {
  return {
    marker,
    page_start: 10,
    page_end: 10,
    section_number: "4.1",
    section_title: "Annual leave",
    snippet: "Full time staff are entitled to 20 working days…",
    ...changes,
  };
}

const texts = (lines: ReturnType<typeof answerLines>) => lines.map((line) => line.map((segment) => segment.text));
const markers = (lines: ReturnType<typeof answerLines>) =>
  lines.map((line) => line.map((segment) => segment.citations.map((citation) => citation.marker)));

describe("answerLines", () => {
  it("gives each marked sentence its own citations, with the markers removed", () => {
    const lines = answerLines("Staff get 20 days [S1]. Unused days can be carried over [S2].", [cite("S1"), cite("S2")]);

    expect(texts(lines)).toEqual([["Staff get 20 days.", "Unused days can be carried over."]]);
    expect(markers(lines)).toEqual([[["S1"], ["S2"]]]);
  });

  it("keeps the sentence's punctuation whether the marker comes before or after it", () => {
    const lines = answerLines("Before the stop [S1]. After the stop. [S2] A question? [S1]", [cite("S1"), cite("S2")]);

    expect(texts(lines)).toEqual([["Before the stop.", "After the stop.", "A question?"]]);
    expect(markers(lines)).toEqual([[["S1"], ["S2"], ["S1"]]]);
  });

  it("stacks all of a segment's citations in the order its markers are written", () => {
    const lines = answerLines("Leave is shared between parents [S3][S1][S2].", [cite("S1"), cite("S2"), cite("S3")]);

    expect(texts(lines)).toEqual([["Leave is shared between parents."]]);
    expect(markers(lines)).toEqual([[["S3", "S1", "S2"]]]);
  });

  it("reads markers written with spaces, and never repeats one", () => {
    const lines = answerLines("Twenty days [ S1 ] [S1].", [cite("S1")]);

    expect(markers(lines)).toEqual([[["S1"]]]);
  });

  it("keeps each line of a list or summary apart", () => {
    const content = "The section covers leave.\n- Annual leave is 20 days [S1]\n\n- Sick pay starts on day one [S2]";
    const lines = answerLines(content, [cite("S1"), cite("S2")]);

    expect(texts(lines)).toEqual([
      ["The section covers leave."],
      ["- Annual leave is 20 days"],
      ["- Sick pay starts on day one"],
    ]);
    expect(markers(lines)).toEqual([[[]], [["S1"]], [["S2"]]]);
  });

  it("leaves unmarked text without a mark, and keeps it", () => {
    const lines = answerLines("Staff get 20 days [S1]. The handbook doesn't cover contractors.", [cite("S1")]);

    expect(texts(lines)).toEqual([["Staff get 20 days.", "The handbook doesn't cover contractors."]]);
    expect(markers(lines)).toEqual([[["S1"], []]]);
  });

  it("joins several unmarked sentences to the marker that follows them", () => {
    const lines = answerLines("First fact. Second fact [S1].", [cite("S1")]);

    expect(texts(lines)).toEqual([["First fact. Second fact."]]);
  });

  it("gives a marker on a line of its own to the text before it", () => {
    const lines = answerLines("Staff get 20 days. [S1] [S2]", [cite("S1"), cite("S2")]);

    expect(markers(lines)).toEqual([[["S1", "S2"]]]);
  });

  it("shows text as written, even if it looks like HTML", () => {
    const lines = answerLines('<img src=x onerror="alert(1)"> [S1]', [cite("S1")]);

    expect(texts(lines)).toEqual([['<img src=x onerror="alert(1)">']]);
  });
});

describe("marks", () => {
  it("name the page and the section", () => {
    expect(pageMark(cite("S1"))).toBe("p. 10");
    expect(sectionMark(cite("S1"))).toBe("4.1");
    expect(markLabel(cite("S1"))).toBe("Open page 10, section 4.1");
  });

  it("show a range of pages", () => {
    const range = cite("S1", { page_start: 10, page_end: 11 });

    expect(pageMark(range)).toBe("pp. 10–11");
    expect(markLabel(range)).toBe("Open pages 10 to 11, section 4.1");
  });

  it("use the title of a section without a number", () => {
    const untitled = cite("S1", { page_start: 3, page_end: 3, section_number: null, section_title: "Introduction" });

    expect(sectionMark(untitled)).toBe("Introduction");
    expect(markLabel(untitled)).toBe("Open page 3, Introduction");
  });

  it("don't say section twice", () => {
    expect(markLabel(cite("S1", { section_number: "Section 4" }))).toBe("Open page 10, section 4");
  });
});

describe("what the wait says", () => {
  it.each([
    ["What does page 12 say?", "Reading page 12…"],
    ["Explain pages 10 to 11", "Reading pages 10 to 11…"],
    ["pp. 4-5 please", "Reading pages 4 to 5…"],
    ["Summarise section 4.6", "Summarising section 4.6…"],
    ["What's in chapter 3?", "Summarising chapter 3…"],
    ["Give me an overview of probation", "Summarising the section…"],
    ["How many days of leave do I get?", "Searching the handbook…"],
  ])("%s", (question, label) => {
    expect(waitLabel(question)).toBe(label);
  });
});

describe("asking about sections", () => {
  const section = (changes: Partial<Section>): Section => ({
    number: "4.1", title: "Annual leave", level: 2, start_page: 10, end_page: 11, kind: "body", ...changes,
  });

  it("names a numbered section by number, otherwise by title", () => {
    expect(summariseRequest(section({}))).toBe("Summarise section 4.1");
    expect(summariseRequest(section({ number: "Section 4" }))).toBe("Summarise section 4");
    expect(summariseRequest(section({ number: null, title: "Probation" }))).toBe("Summarise Probation");
    expect(summariseRequest(section({ number: "IV" }))).toBe("Summarise Annual leave");
  });

  it("suggests the first top level sections and their first page, never front matter", () => {
    const sections = [
      section({ number: null, title: "Contents", level: 1, start_page: 1, kind: "front_matter" }),
      section({ number: "1", title: "Welcome", level: 1, start_page: 3 }),
      section({ number: "1.1", title: "About us", level: 2, start_page: 3 }),
      section({ number: "2", title: "Leave", level: 1, start_page: 8 }),
      section({ number: "3", title: "Pay", level: 1, start_page: 12 }),
    ];

    expect(suggestions(sections)).toEqual(["Summarise section 1", "Summarise section 2", "What does page 3 say?"]);
  });
});

describe("workedLines", () => {
  const WORKED = [
    "You'll get 10 days of annual leave this leave year. [S1]",
    "Rule: Joiners get leave in proportion to complete months worked. [S1]",
    "From your question: You start on 1 March: 6 complete months.",
    "Step: 20 × 6 ÷ 12 = 10 [S1]",
    "Step: 10 + 0 = 10 [S2]",
    "Worked out from 4.1 Annual leave, 4.3 Carry over: 10 days of annual leave. [S1][S2]",
  ].join("\n");

  it("gives each line its kind, numbers the steps and takes the result's label", () => {
    const lines = workedLines(WORKED, [cite("S1"), cite("S2", { section_number: "4.3" })]);

    expect(lines.map((line) => [line.kind, line.label])).toEqual([
      ["answer", null], ["rule", null], ["from_question", null], ["step", "1"], ["step", "2"],
      ["conclusion", "Worked out from 4.1 Annual leave, 4.3 Carry over"],
    ]);
    expect(lines[3].segments).toEqual([{ text: "20 × 6 ÷ 12 = 10", citations: [cite("S1")] }]);
    expect(lines[5].segments[0].text).toBe("10 days of annual leave.");
    expect(lines[5].segments[0].citations.map((c) => c.marker)).toEqual(["S1", "S2"]);
    expect(lines[2].segments).toEqual([{ text: "You start on 1 March: 6 complete months.", citations: [] }]);
  });

  it("knows a Not covered line and the line for steps that couldn't be checked", () => {
    const lines = workedLines(`Not covered: The handbook doesn't mention overtime.\n${UNCHECKED_LINE}`, []);

    expect(lines.map((line) => line.kind)).toEqual(["not_covered", "unchecked"]);
    expect(lines[0].segments[0].text).toBe("The handbook doesn't mention overtime.");
  });

  it("reads an older answer's Given line as a fact from the question", () => {
    const [line] = workedLines("Given: You work 3 days a week.", []);

    expect(line.kind).toBe("from_question");
    expect(line.segments[0].text).toBe("You work 3 days a week.");
  });

  it("leaves a prefix in the middle of a line alone", () => {
    expect(workedLines("The Rule: is plain text here. [S1]", [cite("S1")])[0].kind).toBe("answer");
  });
});

describe("markGroups", () => {
  const at = (marker: string, page_start: number, section_number: string | null, page_end = page_start, section_title = "Pay") =>
    cite(marker, { page_start, page_end, section_number, section_title });

  it("makes one mark per page, in the order first cited, with each section once", () => {
    const groups = markGroups([at("S1", 8, "3.1"), at("S2", 8, "3.3"), at("S3", 9, "3.5"), at("S4", 8, "3.4"), at("S5", 8, "3.1")]);

    expect(groups.map((group) => group.citations.map((c) => c.marker))).toEqual([["S1", "S2", "S4", "S5"], ["S3"]]);
    expect(groupSections(groups[0])).toEqual(["3.1", "3.3", "3.4"]);
    expect(groupLabel(groups[0])).toBe("Open page 8, sections 3.1, 3.3 and 3.4");
    expect(groupLabel(groups[1])).toBe("Open page 9, section 3.5");
  });

  it("keeps a page range apart from its pages", () => {
    const groups = markGroups([at("S1", 10, "4.1"), at("S2", 10, "4.4", 11), at("S3", 11, "4.5"), at("S4", 10, "4.2", 11)]);

    expect(groups.map((group) => groupSections(group))).toEqual([["4.1"], ["4.4", "4.2"], ["4.5"]]);
    expect(groupLabel(groups[1])).toBe("Open pages 10 to 11, sections 4.4 and 4.2");
  });

  it("names sections without numbers by their titles", () => {
    const [group] = markGroups([at("S1", 3, null, 3, "Introduction"), at("S2", 3, null, 3, "Scope")]);

    expect(groupLabel(group)).toBe("Open page 3, Introduction and Scope");
  });
});
