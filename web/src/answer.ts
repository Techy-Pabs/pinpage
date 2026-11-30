// Turning an answer's text into what the answer sheet shows: lines of
// segments, each with the citations its markers name. Pure functions, no
// React, so every rule is tested on its own.
//
// The API's content is plain text with markers right after what they cite:
// "… 20 days [S1]." or "… 20 days. [S1]" or "[S1][S3]". Lists and summaries
// put one point per line. Invalid markers were already removed by the API.

import type { Citation, Section } from "./api";

export type Segment = {
  /** The text shown: markers removed, its own punctuation kept */
  text: string;
  /** The citations its markers name, in the order they are written */
  citations: Citation[];
};

// One group of adjacent markers ([S1] or [S1][S3], spaces allowed), the
// space before it, and closing punctuation right after it
const MARKER_GROUP = /\s*((?:\[\s*S\d+\s*\]\s*)+)([.!?:;,)]*)/gi;
const ONE_MARKER = /S(\d+)/gi;

function markersIn(group: string): string[] {
  return [...group.matchAll(ONE_MARKER)].map((match) => `S${match[1]}`);
}

/** One line: a segment per run of text ending in markers, plus any
    unmarked text after the last one. */
function lineSegments(line: string, byMarker: Map<string, Citation>): Segment[] {
  const segments: Segment[] = [];
  let start = 0;
  for (const match of line.matchAll(MARKER_GROUP)) {
    const end = match.index ?? 0;
    const text = (line.slice(start, end) + match[2]).trim();
    const citations: Citation[] = [];
    for (const marker of markersIn(match[1])) {
      const citation = byMarker.get(marker.toUpperCase());
      if (citation && !citations.includes(citation)) citations.push(citation);
    }
    if (text || citations.length) {
      if (!text && segments.length) segments[segments.length - 1].citations.push(...citations);
      else segments.push({ text, citations });
    }
    start = end + match[0].length;
  }
  const rest = line.slice(start).trim();
  if (rest) segments.push({ text: rest, citations: [] });
  return segments;
}

/** The answer as lines of segments. Empty lines are dropped. */
export function answerLines(content: string, citations: Citation[] | null): Segment[][] {
  const byMarker = new Map((citations ?? []).map((citation) => [citation.marker.toUpperCase(), citation]));
  return content
    .split(/\r?\n/)
    .map((line) => lineSegments(line, byMarker))
    .filter((segments) => segments.length > 0);
}

// --- Worked-out answers -------------------------------------------------------------------------------
//
// A worked-out answer (mode "worked") is the same plain text, one item per
// line, each line starting with its kind. The server has already dropped
// uncited rules and steps, checked every step's arithmetic, and written the
// "Worked out from <sections>:" label itself.

export type WorkedKind = "answer" | "rule" | "from_question" | "step" | "conclusion" | "not_covered" | "unchecked";

export type WorkedLine = {
  kind: WorkedKind;
  /** The conclusion's label ("Worked out from 4.1 Annual leave"); a step's number ("1") */
  label: string | null;
  segments: Segment[];
};

/** The server's line when a step couldn't be checked (app/services/worked.py FIXED_LINE). */
export const UNCHECKED_LINE = "Pinpage couldn't check every step, so there's no worked-out total.";

// "Given" is the earlier name of "From your question", in answers saved before the change
const WORKED_PREFIX = /^(Rule|From your question|Given|Step|Not covered):\s*/;
const KINDS: Record<string, WorkedKind> = {
  Rule: "rule",
  "From your question": "from_question",
  Given: "from_question",
  Step: "step",
  "Not covered": "not_covered",
};
const CONCLUSION = /^(Worked out from [^:\n]+):\s*/;

/** A worked-out answer's lines, each with its kind and its segments (prefixes removed). */
export function workedLines(content: string, citations: Citation[] | null): WorkedLine[] {
  const byMarker = new Map((citations ?? []).map((citation) => [citation.marker.toUpperCase(), citation]));
  const lines: WorkedLine[] = [];
  let steps = 0;
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    let kind: WorkedKind = "answer";
    let label: string | null = null;
    let text = line;
    const conclusion = line.match(CONCLUSION);
    const prefix = line.match(WORKED_PREFIX);
    if (conclusion) {
      kind = "conclusion";
      label = conclusion[1];
      text = line.slice(conclusion[0].length);
    } else if (prefix) {
      kind = KINDS[prefix[1]];
      text = line.slice(prefix[0].length);
      if (kind === "step") label = String(++steps);
    } else if (line === UNCHECKED_LINE) {
      kind = "unchecked";
    }
    const segments = lineSegments(text, byMarker);
    if (segments.length) lines.push({ kind, label, segments });
  }
  return lines;
}

// --- Marks --------------------------------------------------------------------------------------------

/** An overview line can cite many passages (a section line cites every
    subsection it covers). Its margin shows one mark per page instead: the
    first citation there, so the marks never stack far below the line. */
export function onePerPage(citations: Citation[]): Citation[] {
  const seen = new Set<number>();
  return citations.filter((citation) => !seen.has(citation.page_start) && seen.add(citation.page_start));
}

/** "p. 10", or "pp. 10–11" for a range. */
export function pageMark(citation: Citation): string {
  return citation.page_start === citation.page_end
    ? `p. ${citation.page_start}`
    : `pp. ${citation.page_start}–${citation.page_end}`;
}

/** What goes under the page: the section's number, or its title when it has none. */
export function sectionMark(citation: Citation): string {
  return citation.section_number || citation.section_title;
}

/** "Open page 10, section 4.1", "Open pages 10 to 11, section 4.1", "Open page 3, Introduction". */
export function markLabel(citation: Citation): string {
  const pages =
    citation.page_start === citation.page_end
      ? `page ${citation.page_start}`
      : `pages ${citation.page_start} to ${citation.page_end}`;
  const section = citation.section_number
    ? /^section\b/i.test(citation.section_number)
      ? citation.section_number.replace(/^section/i, "section")
      : `section ${citation.section_number}`
    : citation.section_title;
  return `Open ${pages}, ${section}`;
}

/** One margin mark: a page (or range) and every citation of the sentence on it. */
export type MarkGroup = { citations: Citation[] };

/** A sentence's citations as marks: one per page or range, in the order first
    cited, so a sentence citing three sections on one page gets one mark, not three. */
export function markGroups(citations: Citation[]): MarkGroup[] {
  const groups = new Map<string, MarkGroup>();
  for (const citation of citations) {
    const key = `${citation.page_start}-${citation.page_end}`;
    const group = groups.get(key);
    if (group) group.citations.push(citation);
    else groups.set(key, { citations: [citation] });
  }
  return [...groups.values()];
}

/** The sections under a mark: "4.1", or each one once: ["3.1", "3.3", "3.4"]. */
export function groupSections(group: MarkGroup): string[] {
  return [...new Set(group.citations.map(sectionMark))];
}

/** "Open page 8, sections 3.1, 3.3 and 3.4"; a group of one reads as markLabel. */
export function groupLabel(group: MarkGroup): string {
  const [first] = group.citations;
  const names = groupSections(group);
  if (names.length === 1) return markLabel(first);
  const pages = first.page_start === first.page_end ? `page ${first.page_start}` : `pages ${first.page_start} to ${first.page_end}`;
  const numbered = group.citations.every((citation) => citation.section_number);
  const list = `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return `Open ${pages}, ${numbered ? "sections " : ""}${list}`;
}

// --- What a question asks for (only to label the wait; the API decides) ----------------------------

const PAGE_RANGE = /\b(?:pages?|pp\.?)\s*(\d{1,6})\s*(?:-|–|—|to|through)\s*(\d{1,6})\b/i;
const PAGE_SINGLE = /(?:\bpages?\s*|\bp\.\s*)(\d{1,6})\b/i;
const SECTION_REF = /\b(section|chapter|part)\s+(\d{1,3}(?:\.\d{1,3})*|[ivxlc]{1,6})\b/i;
const SUMMARY_VERBS = /\b(?:summari[sz]e|summary\s+of|overview\s+of)\b/i;

/** The waiting line's words, guessed from the question the way the API reads it. */
export function waitLabel(question: string): string {
  const range = question.match(PAGE_RANGE);
  if (range) return `Reading pages ${range[1]} to ${range[2]}…`;
  const page = question.match(PAGE_SINGLE);
  if (page) return `Reading page ${page[1]}…`;
  const section = question.match(SECTION_REF);
  if (section) return `Summarising ${section[1].toLowerCase()} ${section[2]}…`;
  if (SUMMARY_VERBS.test(question)) return "Summarising the section…";
  return "Searching the handbook…";
}

// --- Asking about a section ----------------------------------------------------------------------------

/** What Summarise sends: by number when the API can match it ("section 4.1"),
    otherwise by title ("Summarise Annual leave"). */
export function summariseRequest(section: Pick<Section, "number" | "title">): string {
  const number = section.number?.trim();
  if (number && /^\d{1,3}(?:\.\d{1,3})*$/.test(number)) return `Summarise section ${number}`;
  if (number && /^(section|chapter|part)\s+\S+$/i.test(number)) return `Summarise ${number.toLowerCase()}`;
  return `Summarise ${section.title}`;
}

/** Up to three questions this document can answer, from its own sections. */
export function suggestions(sections: Section[]): string[] {
  const body = sections.filter((section) => section.kind === "body");
  const top = body.filter((section) => section.level === 1);
  const picked: string[] = [];
  for (const section of (top.length ? top : body).slice(0, 2)) picked.push(summariseRequest(section));
  const firstPage = body[0]?.start_page;
  if (firstPage) picked.push(`What does page ${firstPage} say?`);
  return picked;
}
