// Finding a citation's snippet on a rendered PDF page, so the viewer can
// mark the cited passage. Pure functions: the page's text-layer spans in,
// the first and last span of the match out, or null.
//
// The snippet is the start of the cited chunk (up to 200 characters, from
// the backend's own text extraction). pdf.js splits the same text into
// spans differently, so both sides are reduced to lower-case letters and
// digits before comparing: spacing, line breaks, hyphens at line ends,
// quotes and dashes can't stop a match. A match must be long enough to
// trust and found exactly once on the page; otherwise nothing is marked.
// The viewer never guesses.

/** Snippets shorter than this (in letters and digits) are never looked for. The
    whole snippet must match, so every match is at least this long. */
export const MIN_MATCH = 20;

export type Passage = { first: number; last: number };

function reduce(text: string): string {
  return text.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "").replace(/\p{M}/gu, "");
}

/** The spans' reduced text joined, and for each of its characters, the span it came from. */
function reducedPage(spans: string[]): { text: string; owner: number[] } {
  let text = "";
  const owner: number[] = [];
  spans.forEach((span, index) => {
    const reduced = reduce(span);
    text += reduced;
    for (let i = 0; i < reduced.length; i++) owner.push(index);
  });
  return { text, owner };
}

/** The first and last span holding the snippet, or null if it isn't found exactly once. */
export function findPassage(spans: string[], snippet: string): Passage | null {
  const needle = reduce(snippet.replace(/…\s*$/, ""));
  if (needle.length < MIN_MATCH) return null;
  const { text, owner } = reducedPage(spans);

  const start = text.indexOf(needle);
  if (start === -1) return null;
  if (text.indexOf(needle, start + 1) !== -1) return null; // twice on the page: don't guess which

  return { first: owner[start], last: owner[start + needle.length - 1] };
}
