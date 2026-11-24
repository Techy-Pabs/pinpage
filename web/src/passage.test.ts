import { describe, expect, it } from "vitest";
import { findPassage } from "./passage";

const page = [
  "4.1 Annual leave",
  "Full time staff are entitled to 20 working days of paid",
  "annual leave in each leave year, in addition to public",
  "holidays. The leave year runs from 1 September.",
  "4.2 Sick leave",
];

describe("findPassage", () => {
  it("finds a snippet spread over several spans", () => {
    const snippet = "Full time staff are entitled to 20 working days of paid annual leave in each leave year, in addition…";

    expect(findPassage(page, snippet)).toEqual({ first: 1, last: 2 });
  });

  it("returns null when the snippet isn't on the page", () => {
    expect(findPassage(page, "Probation lasts six months from your start date, and can be extended once.")).toBeNull();
  });

  it("ignores differences in spacing and line breaks", () => {
    const spans = ["Full   time staff", "are\nentitled to 20", "working  days of paid annual leave"];

    expect(findPassage(spans, "Full time staff are entitled to 20 working days of paid annual leave")).toEqual({
      first: 0,
      last: 2,
    });
  });

  it("ignores a word hyphenated across a line", () => {
    const spans = ["Staff in their first year of employ-", "ment may not carry leave over."];

    expect(findPassage(spans, "Staff in their first year of employment may not carry leave over.")).toEqual({
      first: 0,
      last: 1,
    });
  });

  it("ignores hyphens, dashes and quotes written differently", () => {
    const spans = ["Part–time staff get leave “pro rata” — in proportion to their hours."];

    expect(findPassage(spans, 'Part-time staff get leave "pro rata" - in proportion to their hours.')).toEqual({
      first: 0,
      last: 0,
    });
  });

  it("ignores the ellipsis the API adds to a shortened snippet", () => {
    expect(findPassage(page, "The leave year runs from 1 September…")).toEqual({ first: 3, last: 3 });
  });

  it("marks only the spans the snippet covers", () => {
    expect(findPassage(page, "holidays. The leave year runs from 1 September. 4.2 Sick leave")).toEqual({
      first: 3,
      last: 4,
    });
  });

  it("refuses to guess when the snippet appears twice", () => {
    const spans = ["Speak to your manager before booking leave.", "Footer", "Speak to your manager before booking leave."];

    expect(findPassage(spans, "Speak to your manager before booking leave.")).toBeNull();
  });

  it("never looks for a snippet too short to trust", () => {
    expect(findPassage(page, "4.2 Sick leave")).toBeNull();
    expect(findPassage(page, "…")).toBeNull();
  });
});
