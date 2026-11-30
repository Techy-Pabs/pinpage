import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Citation, Conversation, Message, Overview, PinpageDocument, Section } from "../api";
import { formatTime } from "../format";
import { errorBody, mockApi, renderApp, USAGE } from "../test/helpers";
import { POLL_MS } from "./Library";
import { OVERVIEW_MAX_POLLS } from "./Workspace";
import { setPdfPages } from "../test/reactPdfMock";

const DOC = "11111111-1111-4111-8111-111111111111";
const CONV = "22222222-2222-4222-8222-222222222222";
const OLDER = "33333333-3333-4333-8333-333333333333";

const document: PinpageDocument = {
  id: DOC, title: "Lantern Hill handbook", original_filename: "Lantern Hill handbook.pdf", size_bytes: 2_000_000,
  page_count: 24, status: "ready", stage: null, error_code: null, error_message: null,
  created_at: "2026-11-17T09:00:00Z", processed_at: "2026-11-17T09:01:00Z", needs_reembedding: false,
};

const sections: Section[] = [
  { number: null, title: "Contents", level: 1, start_page: 1, end_page: 2, kind: "front_matter" },
  { number: "4", title: "Leave", level: 1, start_page: 10, end_page: 14, kind: "body" },
  { number: "4.1", title: "Annual leave", level: 2, start_page: 10, end_page: 10, kind: "body" },
  { number: "5", title: "Pay", level: 1, start_page: 15, end_page: 18, kind: "body" },
];

function conversation(id: string, title: string): Conversation {
  return { id, document_id: DOC, title, created_at: "2026-11-17T10:00:00Z", updated_at: "2026-11-17T10:00:00Z" };
}

function cite(marker: string, changes: Partial<Citation> = {}): Citation {
  return {
    marker, page_start: 10, page_end: 10, section_number: "4.1", section_title: "Annual leave",
    snippet: "Full time staff are entitled to 20 working days…", ...changes,
  };
}

let serial = 0;
function question(content: string): Message {
  serial += 1;
  return { id: `q${serial}`, role: "user", content, outcome: null, citations: null, mode: null, retrieval_query: null, created_at: "2026-11-17T10:00:00Z" };
}
function answer(content: string, changes: Partial<Message> = {}): Message {
  serial += 1;
  return {
    id: `a${serial}`, role: "assistant", content, outcome: "answered", citations: [cite("S1")], mode: "question",
    retrieval_query: null, created_at: "2026-11-17T10:00:05Z", ...changes,
  };
}

type Routes = Parameters<typeof mockApi>[0];

const MISSING: Overview = { status: "missing", points: [], sections: [], questions: [], error_code: null };

/** The API for an open workspace: the document, its sections, these conversations, and their messages. */
function workspaceApi(
  conversations: Conversation[],
  messages: Record<string, Message[]> = {},
  extra: Routes = {},
) {
  const routes: Routes = {
    [`GET /documents/${DOC}`]: { status: 200, body: document },
    [`GET /documents/${DOC}/sections`]: { status: 200, body: sections },
    [`GET /documents/${DOC}/overview`]: { status: 200, body: MISSING },
    [`GET /documents/${DOC}/conversations`]: { status: 200, body: conversations },
    "GET /usage": { status: 200, body: USAGE },
    ...extra,
  };
  for (const c of conversations) {
    routes[`GET /conversations/${c.id}`] ??= { status: 200, body: { ...c, messages: messages[c.id] ?? [] } };
  }
  return mockApi(routes);
}

/** A reply the test sends when it chooses, recording the request's abort signal. */
function deferred() {
  let send: (reply: { status: number; body?: unknown }) => void = () => {};
  let signal: AbortSignal | undefined;
  const handler = ({ init }: { init: RequestInit }) =>
    new Promise<{ status: number; body?: unknown }>((resolve) => {
      signal = init.signal ?? undefined;
      send = resolve;
    });
  return { handler, send: (reply: { status: number; body?: unknown }) => act(async () => send(reply)), signal: () => signal };
}

beforeEach(() => {
  sessionStorage.setItem("pinpage.token", "tok");
});

async function openWorkspace(path = `/documents/${DOC}`) {
  const view = renderApp(path);
  await screen.findByRole("main", { name: "Answer sheet" });
  return view;
}

const box = () => screen.getByRole("textbox", { name: "Your question" });
const usageLine = () => window.document.getElementById("question-usage");
const askButton = () => screen.getByRole("button", { name: /^(Ask|Asking…)$/ });

async function type(text: string) {
  const user = userEvent.setup();
  await user.type(box(), text);
  await user.click(askButton());
  return user;
}

// --- Reading answers -------------------------------------------------------------------------------

describe("the answer sheet", () => {
  it("opens the newest conversation, with each sentence's marks in the margin", async () => {
    workspaceApi([conversation(CONV, "Leave"), conversation(OLDER, "Older")], {
      [CONV]: [
        question("How much annual leave do new staff get?"),
        answer("Staff get 20 days [S1]. Unused days can be carried over [S2].", {
          citations: [cite("S1"), cite("S2", { page_start: 11, page_end: 12, section_number: "4.3", section_title: "Carry over" })],
        }),
      ],
    });

    await openWorkspace();

    expect(await screen.findByText("How much annual leave do new staff get?")).toHaveClass("text-ballpoint");
    expect(screen.getByText("Staff get 20 days.")).toBeInTheDocument();
    const first = screen.getByRole("button", { name: "Open page 10, section 4.1" });
    expect(first).toHaveTextContent("p. 10");
    expect(first).toHaveTextContent("4.1");
    expect(screen.getByRole("button", { name: "Open pages 11 to 12, section 4.3" })).toHaveTextContent("pp. 11–12");
    expect(screen.getByRole("button", { name: "Leave" })).toHaveAttribute("aria-current", "true");
  });

  it("lets a page range wrap in a narrow margin: after pp., and on a phone after the dash, never inside a number", async () => {
    workspaceApi([conversation(CONV, "Leave")], {
      [CONV]: [
        question("Leave?"),
        answer("Staff get 20 days [S1]. Unused days can be carried over [S2].", {
          citations: [cite("S1"), cite("S2", { page_start: 100, page_end: 101, section_number: "4.3" })],
        }),
      ],
    });
    await openWorkspace();

    const single = await screen.findByRole("button", { name: "Open page 10, section 4.1" });
    const range = screen.getByRole("button", { name: "Open pages 100 to 101, section 4.3" });
    expect(range).toHaveTextContent("pp. 100–101");
    const mark = range.firstElementChild!;
    const [prefix, pages] = Array.from(mark.querySelectorAll("span"));
    expect(prefix).toHaveTextContent("pp.");
    expect(prefix).toHaveClass("whitespace-nowrap");
    expect(mark).not.toHaveClass("whitespace-nowrap"); // the mark may wrap after "pp." and, on a phone, after the dash
    expect(pages).toHaveTextContent("100–101");
    expect(pages).toHaveClass("md:whitespace-nowrap"); // above phone width the pages stay together
    expect(single.firstElementChild!.querySelector("span")).toHaveClass("whitespace-nowrap");
    expect(single.firstElementChild).toHaveTextContent("p. 10");
  });

  it("tints a mark's sentence while the mark is hovered or focused", async () => {
    workspaceApi([conversation(CONV, "Leave")], {
      [CONV]: [question("Leave?"), answer("Staff get 20 days [S1]. Ask your manager first.")],
    });
    const user = userEvent.setup();
    await openWorkspace();
    const mark = await screen.findByRole("button", { name: "Open page 10, section 4.1" });
    const sentence = screen.getByText("Staff get 20 days.");

    await user.hover(mark);
    expect(sentence).toHaveClass("bg-examiner-tint");
    expect(screen.getByText("Ask your manager first.")).not.toHaveClass("bg-examiner-tint");
    await user.unhover(mark);
    expect(sentence).not.toHaveClass("bg-examiner-tint");

    act(() => mark.focus());
    expect(sentence).toHaveClass("bg-examiner-tint");
  });

  it("stacks all of a sentence's marks in the margin, in marker order", async () => {
    workspaceApi([conversation(CONV, "Leave")], {
      [CONV]: [
        question("Who shares parental leave?"),
        answer("Leave can be shared between parents [S3][S1][S2].", {
          citations: [
            cite("S1", { page_start: 12, page_end: 12, section_number: "4.4" }),
            cite("S2", { page_start: 13, page_end: 13, section_number: "4.5" }),
            cite("S3", { page_start: 14, page_end: 14, section_number: "4.6" }),
          ],
        }),
      ],
    });

    await openWorkspace();

    const sentence = await screen.findByText("Leave can be shared between parents.");
    const row = sentence.parentElement!;
    const marks = within(row).getAllByRole("button").map((mark) => mark.getAttribute("aria-label"));
    expect(marks).toEqual(["Open page 14, section 4.6", "Open page 12, section 4.4", "Open page 13, section 4.5"]);
  });

  it("marks a not found answer with No page, in muted ink", async () => {
    workspaceApi([conversation(CONV, "Gym")], {
      [CONV]: [
        question("Is there a gym?"),
        answer("I couldn't find this in the document. Try rephrasing, or ask about a specific section.", {
          outcome: "not_found", citations: [],
        }),
      ],
    });

    await openWorkspace();

    const sentence = await screen.findByText(/I couldn't find this in the document/);
    expect(sentence).toHaveClass("text-ink-muted");
    expect(within(sentence.closest<HTMLElement>("[data-outcome=not_found]")!).getByText("No page")).toHaveClass("text-ink-muted");
    expect(screen.queryByRole("button", { name: /^Open page/ })).toBeNull();
  });

  it("shows page answers and section summaries on the same sheet, line by line", async () => {
    workspaceApi([conversation(CONV, "Pages")], {
      [CONV]: [
        question("What does page 10 say?"),
        answer("Page 10 sets out annual leave [S1].", { mode: "page" }),
        question("Summarise section 4"),
        answer("The section covers leave.\nAnnual leave is 20 days [S1]\nSick pay starts on day one [S2]", {
          mode: "section",
          citations: [cite("S1"), cite("S2", { page_start: 13, page_end: 13, section_number: "4.5", section_title: "Sick leave" })],
        }),
      ],
    });

    await openWorkspace();

    expect(await screen.findByText("Page 10 sets out annual leave.")).toBeInTheDocument();
    expect(screen.getByText("The section covers leave.")).toBeInTheDocument();
    expect(screen.getByText("Annual leave is 20 days")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open page 13, section 4.5" })).toBeInTheDocument();
  });

  it("shows an answer's text as text, never as HTML", async () => {
    workspaceApi([conversation(CONV, "Odd")], {
      [CONV]: [question("<b>bold?</b>"), answer('<img src=x onerror="alert(1)"> is all it says [S1].')],
    });

    const view = await openWorkspace();

    expect(await screen.findByText('<img src=x onerror="alert(1)"> is all it says.')).toBeInTheDocument();
    expect(screen.getByText("<b>bold?</b>")).toBeInTheDocument();
    expect(view.container.querySelector("img, b")).toBeNull();
  });

  it("marks the open mark as pressed, ready for the page viewer", async () => {
    workspaceApi([conversation(CONV, "Leave")], { [CONV]: [question("Leave?"), answer("Staff get 20 days [S1].")] });
    const user = userEvent.setup();
    await openWorkspace();
    const mark = await screen.findByRole("button", { name: "Open page 10, section 4.1" });

    await user.click(mark);

    expect(mark).toHaveAttribute("aria-pressed", "true");
  });
});

// --- Asking ----------------------------------------------------------------------------------------

describe("asking", () => {
  it("shows the question at once, waits with … in the margin, and updates the count after", async () => {
    const reply = deferred();
    const api = workspaceApi([conversation(CONV, "Leave")], {}, {
      [`POST /conversations/${CONV}/messages`]: reply.handler,
      "GET /usage": [{ status: 200, body: USAGE }, { status: 200, body: { ...USAGE, questions_used_today: 9 } }],
    });
    await openWorkspace();
    await waitFor(() => expect(usageLine()).toHaveTextContent("12 of 20 questions left today"));

    await type("How many days of leave?");

    expect(screen.getByText("How many days of leave?")).toHaveClass("text-ballpoint");
    expect(screen.getByText("…")).toBeInTheDocument();
    expect(screen.getByText("Searching the handbook…")).toBeInTheDocument();
    expect(askButton()).toBeDisabled();
    expect(screen.getByRole("button", { name: /Summarise section 4.1/ })).toBeDisabled();
    expect(JSON.parse(api.calls.find((c) => c.method === "POST")!.init.body as string)).toEqual({
      content: "How many days of leave?",
    });

    await reply.send({ status: 201, body: answer("Staff get 20 days [S1].") });

    expect(await screen.findByText("Staff get 20 days.")).toBeInTheDocument();
    expect(screen.queryByText("…")).toBeNull();
    await waitFor(() => expect(usageLine()).toHaveTextContent("11 of 20 questions left today"));
    expect(screen.getByText("Answers can take up to 40 seconds")).toBeInTheDocument();
    expect(screen.getByText(/^Answer: Staff get 20 days\./)).toBeInTheDocument(); // read out
  });

  it("labels the wait by what the question asks for", async () => {
    const reply = deferred();
    workspaceApi([conversation(CONV, "Pages")], {}, { [`POST /conversations/${CONV}/messages`]: reply.handler });
    await openWorkspace();

    await type("What does page 12 say?");

    expect(screen.getByText("Reading page 12…")).toBeInTheDocument();
  });

  it("asks for a section's summary from the rail", async () => {
    const api = workspaceApi([conversation(CONV, "Leave")], {}, {
      [`POST /conversations/${CONV}/messages`]: { status: 201, body: answer("The section covers annual leave [S1].", { mode: "section" }) },
    });
    const user = userEvent.setup();
    await openWorkspace();

    await user.click(await screen.findByRole("button", { name: "Summarise section 4.1, Annual leave" }));

    expect(await screen.findByText("The section covers annual leave.")).toBeInTheDocument();
    expect(JSON.parse(api.calls.find((c) => c.method === "POST")!.init.body as string)).toEqual({
      content: "Summarise section 4.1",
    });
    expect(screen.queryByRole("button", { name: /Summarise.*Contents/ })).toBeNull(); // front matter hidden
  });

  it("stops waiting when the user leaves the page", async () => {
    const reply = deferred();
    workspaceApi([conversation(CONV, "Leave")], {}, { [`POST /conversations/${CONV}/messages`]: reply.handler });
    const view = await openWorkspace();
    await type("How many days of leave?");
    expect(reply.signal()?.aborted).toBe(false);

    view.unmount();

    expect(reply.signal()?.aborted).toBe(true);
  });

  it("keeps the question after a 503, says it wasn't counted, and asks again", async () => {
    const api = workspaceApi([conversation(CONV, "Leave")], {}, {
      [`POST /conversations/${CONV}/messages`]: [
        { status: 503, body: errorBody("ai_unavailable", "Pinpage can't answer right now. Try again in a moment.") },
        { status: 201, body: answer("Staff get 20 days [S1].") },
      ],
    });
    const user = userEvent.setup();
    await openWorkspace();

    await type("How many days of leave?");

    expect(
      await screen.findByText(
        "No answer came back this time. Your question is kept and wasn't counted against today's limit.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("How many days of leave?")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Ask again" }));

    expect(await screen.findByText("Staff get 20 days.")).toBeInTheDocument();
    expect(screen.queryByText(/No answer came back/)).toBeNull();
    expect(screen.getAllByText("How many days of leave?")).toHaveLength(1);
    expect(api.count(`POST /conversations/${CONV}/messages`)).toBe(2);
  });

  it("says plainly when the connection fails, without promising it wasn't counted", async () => {
    workspaceApi([conversation(CONV, "Leave")], {}, {
      [`POST /conversations/${CONV}/messages`]: () => {
        throw new TypeError("Failed to fetch");
      },
    });
    await openWorkspace();

    await type("How many days of leave?");

    expect(await screen.findByText(/Pinpage couldn't be reached before an answer came back/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Ask again" })).toBeInTheDocument();
  });

  it("disables the box after a 429, with the reset time in local time", async () => {
    workspaceApi([conversation(CONV, "Leave")], {}, {
      [`POST /conversations/${CONV}/messages`]: {
        status: 429,
        body: errorBody("daily_limit_reached", "You've asked 20 questions today, the daily limit."),
      },
    });
    await openWorkspace();

    await type("One more?");

    const note = await screen.findByText(/You've asked today's 20 questions/);
    expect(note).toHaveTextContent(`Questions return at ${formatTime(USAGE.resets_at)}.`);
    expect(note).toHaveTextContent("Pages and earlier answers still work.");
    expect(box()).toBeDisabled();
    expect(box()).toHaveValue("One more?"); // kept
    expect(askButton()).toBeDisabled();
  });

  it("starts disabled when today's questions are already used", async () => {
    workspaceApi([conversation(CONV, "Leave")], {}, {
      "GET /usage": { status: 200, body: { ...USAGE, questions_used_today: 20 } },
    });
    await openWorkspace();

    expect(await screen.findByText(/You've asked today's 20 questions/)).toBeInTheDocument();
    expect(box()).toBeDisabled();
    expect(usageLine()).toHaveTextContent("0 of 20 questions left today");
  });

  it("explains a document prepared with the local test AI, with a way to the library", async () => {
    workspaceApi([conversation(CONV, "Leave")], {}, {
      [`POST /conversations/${CONV}/messages`]: {
        status: 409,
        body: errorBody("embedded_with_fake_ai", "This document was prepared with the local test AI. Retry it to prepare it for real answers."),
      },
    });
    await openWorkspace();

    await type("How many days of leave?");

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("prepared with the local test AI");
    expect(within(alert).getByRole("link", { name: "Go to the library" })).toHaveAttribute("href", "/library");
    expect(box()).toHaveValue("How many days of leave?");
  });

  it("returns to the library when the document is gone", async () => {
    mockApi({
      [`GET /documents/${DOC}`]: { status: 404, body: errorBody("document_not_found", "Document not found.") },
      "GET /usage": { status: 200, body: USAGE },
      "GET /documents": { status: 200, body: [] },
      "GET /limits": { status: 200, body: {} },
    });

    renderApp(`/documents/${DOC}`);

    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent(/^\/library$/));
  });
});

// --- Conversations ----------------------------------------------------------------------------------

describe("conversations", () => {
  it("a new one suggests questions that fill the box without asking", async () => {
    const api = workspaceApi([]);
    const user = userEvent.setup();
    await openWorkspace();

    expect(await screen.findByText("You could ask")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Summarise section 4" }));

    expect(box()).toHaveValue("Summarise section 4");
    expect(box()).toHaveFocus();
    expect(api.count(`POST /documents/${DOC}/conversations`)).toBe(0);
    expect(screen.getByRole("button", { name: "What does page 10 say?" })).toBeInTheDocument();
  });

  it("is created by its first question", async () => {
    const created = conversation(CONV, "New conversation");
    const api = workspaceApi([], {}, {
      [`POST /documents/${DOC}/conversations`]: { status: 201, body: created },
      [`POST /conversations/${CONV}/messages`]: { status: 201, body: answer("Staff get 20 days [S1].") },
    });
    await openWorkspace();
    await screen.findByText("You could ask");

    await type("How many days of leave?");

    expect(await screen.findByText("Staff get 20 days.")).toBeInTheDocument();
    expect(api.count(`POST /documents/${DOC}/conversations`)).toBe(1);
    expect(screen.getByText("How many days of leave?")).toBeInTheDocument();
    expect(screen.getByTestId("where")).toHaveTextContent(`?c=${CONV}`);
  });

  it("New conversation opens an empty sheet, and switching loads another conversation", async () => {
    workspaceApi([conversation(CONV, "Leave"), conversation(OLDER, "Pay")], {
      [CONV]: [question("Leave?"), answer("Staff get 20 days [S1].")],
      [OLDER]: [question("When is payday?"), answer("Salaries are paid on the 28th [S1].")],
    });
    const user = userEvent.setup();
    await openWorkspace();
    await screen.findByText("Staff get 20 days.");

    await user.click(screen.getByRole("button", { name: "New conversation" }));
    expect(await screen.findByText("You could ask")).toBeInTheDocument();
    expect(screen.queryByText("Staff get 20 days.")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Pay" }));
    expect(await screen.findByText("Salaries are paid on the 28th.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Pay" })).toHaveAttribute("aria-current", "true");
  });

  it("switching conversation stops waiting for an answer", async () => {
    const reply = deferred();
    workspaceApi([conversation(CONV, "Leave"), conversation(OLDER, "Pay")], {}, {
      [`POST /conversations/${CONV}/messages`]: reply.handler,
    });
    const user = userEvent.setup();
    await openWorkspace();
    await type("How many days of leave?");

    await user.click(screen.getByRole("button", { name: "Pay" }));

    expect(reply.signal()?.aborted).toBe(true);
    await waitFor(() => expect(screen.queryByText("How many days of leave?")).toBeNull());
    expect(askButton()).toHaveTextContent("Ask");
  });
});

describe("deleting a conversation", () => {
  const NEWEST = "44444444-4444-4444-8444-444444444444";
  const three = () => [conversation(NEWEST, "Sick pay"), conversation(CONV, "Leave"), conversation(OLDER, "Pay")];
  const messagesOf = {
    [NEWEST]: [question("Sick pay?"), answer("Full pay for 10 days [S1].")],
    [CONV]: [question("Leave?"), answer("Staff get 20 days [S1].")],
    [OLDER]: [question("When is payday?"), answer("Salaries are paid on the 28th [S1].")],
  };
  const deleteOf = (name: string) => screen.getByRole("button", { name: `Delete conversation: ${name}` });
  const confirm = () => screen.getByRole("group", { name: /Delete this conversation\?/ });

  it("asks inside the rail, Keep it first, and Keep it or Escape change nothing", async () => {
    const api = workspaceApi(three(), messagesOf);
    const user = userEvent.setup();
    await openWorkspace();
    await screen.findByText("Full pay for 10 days.");

    await user.click(deleteOf("Leave"));
    expect(confirm()).toHaveTextContent(
      "Delete this conversation? Its questions and answers are removed. This can't be undone.",
    );
    expect(within(confirm()).getByRole("button", { name: "Delete conversation" })).toBeInTheDocument();
    expect(within(confirm()).getByRole("button", { name: "Keep it" })).toHaveFocus();
    expect(screen.queryByRole("dialog")).toBeNull(); // no modal

    await user.click(within(confirm()).getByRole("button", { name: "Keep it" }));
    expect(screen.queryByRole("group", { name: /Delete this conversation/ })).toBeNull();
    expect(deleteOf("Leave")).toHaveFocus();

    await user.click(deleteOf("Leave"));
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("group", { name: /Delete this conversation/ })).toBeNull();
    expect(deleteOf("Leave")).toHaveFocus();
    expect(api.count(`DELETE /conversations/${CONV}`)).toBe(0);
  });

  it("deleting the open conversation opens the next newest, and focus goes to the row in its place", async () => {
    const api = workspaceApi(three(), messagesOf, { [`DELETE /conversations/${NEWEST}`]: { status: 204 } });
    const user = userEvent.setup();
    await openWorkspace();
    await screen.findByText("Full pay for 10 days."); // the newest is open

    await user.click(deleteOf("Sick pay"));
    await user.click(within(confirm()).getByRole("button", { name: "Delete conversation" }));

    expect(await screen.findByText("Staff get 20 days.")).toBeInTheDocument();
    expect(screen.queryByText("Full pay for 10 days.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Sick pay" })).toBeNull();
    expect(screen.getByRole("button", { name: "Leave" })).toHaveAttribute("aria-current", "true");
    expect(screen.getByRole("button", { name: "Leave" })).toHaveFocus();
    expect(screen.getByText("Conversation deleted.")).toBeInTheDocument();
    expect(api.count(`DELETE /conversations/${NEWEST}`)).toBe(1);
  });

  it("deleting a conversation that isn't open leaves the open one as it is", async () => {
    const api = workspaceApi(three(), messagesOf, { [`DELETE /conversations/${OLDER}`]: { status: 204 } });
    const user = userEvent.setup();
    await openWorkspace(`/documents/${DOC}?c=${CONV}`);
    await screen.findByText("Staff get 20 days.");

    await user.click(deleteOf("Pay"));
    await user.click(within(confirm()).getByRole("button", { name: "Delete conversation" }));

    await waitFor(() => expect(screen.queryByRole("button", { name: "Pay" })).toBeNull());
    expect(screen.getByText("Staff get 20 days.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Leave" })).toHaveAttribute("aria-current", "true");
    expect(api.count(`GET /conversations/${CONV}`)).toBe(1); // not loaded again
    // The last row went: focus moves to the row before it
    expect(screen.getByRole("button", { name: "Leave" })).toHaveFocus();
  });

  it("deleting the only conversation opens a new one, with focus on New conversation", async () => {
    workspaceApi([conversation(CONV, "Leave")], messagesOf, { [`DELETE /conversations/${CONV}`]: { status: 204 } });
    const user = userEvent.setup();
    await openWorkspace();
    await screen.findByText("Staff get 20 days.");

    await user.click(deleteOf("Leave"));
    await user.click(within(confirm()).getByRole("button", { name: "Delete conversation" }));

    expect(await screen.findByText("You could ask")).toBeInTheDocument();
    expect(screen.queryByText("Staff get 20 days.")).toBeNull();
    expect(screen.getByRole("button", { name: "New conversation" })).toHaveFocus();
    expect(screen.getByTestId("where")).not.toHaveTextContent("?c=");
  });

  it("doesn't change today's question count", async () => {
    const api = workspaceApi(three(), messagesOf, { [`DELETE /conversations/${NEWEST}`]: { status: 204 } });
    const user = userEvent.setup();
    await openWorkspace();
    await screen.findByText("Full pay for 10 days.");
    const before = usageLine()?.textContent;

    await user.click(deleteOf("Sick pay"));
    await user.click(within(confirm()).getByRole("button", { name: "Delete conversation" }));
    await screen.findByText("Staff get 20 days.");

    expect(usageLine()?.textContent).toBe(before);
    expect(before).toContain("12 of 20");
    expect(api.count("GET /usage")).toBe(1); // only when the page opened
  });

  it("keeps the conversation and says why when deleting fails", async () => {
    workspaceApi(three(), messagesOf, {
      [`DELETE /conversations/${CONV}`]: { status: 500, body: errorBody("internal_error", "Something went wrong on our side.") },
    });
    const user = userEvent.setup();
    await openWorkspace();
    await screen.findByText("Full pay for 10 days.");

    await user.click(deleteOf("Leave"));
    await user.click(within(confirm()).getByRole("button", { name: "Delete conversation" }));

    expect(await within(confirm()).findByText("Pinpage had a problem on its side. Try again in a moment.")).toBeInTheDocument();
    expect(within(confirm()).getByRole("button", { name: "Delete conversation" })).toBeEnabled();
    await user.click(within(confirm()).getByRole("button", { name: "Keep it" }));
    expect(screen.getByRole("button", { name: "Leave" })).toBeInTheDocument();
  });

  it("can't delete the open conversation while it waits for an answer", async () => {
    const reply = deferred();
    workspaceApi([conversation(CONV, "Leave"), conversation(OLDER, "Pay")], messagesOf, {
      [`POST /conversations/${CONV}/messages`]: reply.handler,
    });
    await openWorkspace();
    await screen.findByText("Staff get 20 days.");

    await type("How many days of leave?");

    expect(deleteOf("Leave")).toBeDisabled();
    expect(deleteOf("Pay")).toBeEnabled();
    await reply.send({ status: 201, body: answer("Staff get 20 days [S1].") });
    expect(deleteOf("Leave")).toBeEnabled();
  });
});

// --- The page viewer in the workspace --------------------------------------------------------------

describe("the page viewer", () => {
  const FILE_LINK = `GET /documents/${DOC}/file`;
  const FILE = "GET /bucket/handbook.pdf";
  const viewerRoutes = {
    [FILE_LINK]: { status: 200, body: { url: "https://r2.example.com/bucket/handbook.pdf?sig=1", expires_in: 300 } },
    [FILE]: { status: 200, raw: new TextEncoder().encode("%PDF-1.7 sample") },
  };
  const pagesWith = (texts: Record<number, string[]>) =>
    setPdfPages(Array.from({ length: 24 }, (_, i) => texts[i + 1] ?? [`Page ${i + 1} text.`]));

  function desktop() {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: true, media: query, addEventListener: () => undefined, removeEventListener: () => undefined,
    }));
  }

  const tab = (name: RegExp) => screen.getByRole("tab", { name });
  const pageShown = () => window.document.querySelector(".react-pdf__Page")?.getAttribute("data-page-number");

  it("on a phone, waits for the Page tab, and a mark opens its page there with the passage marked", async () => {
    pagesWith({ 10: ["4.1 Annual leave", "Full time staff are entitled to 20 working days of paid leave."] });
    const api = workspaceApi([conversation(CONV, "Leave")], { [CONV]: [question("Leave?"), answer("Staff get 20 days [S1].")] }, viewerRoutes);
    const user = userEvent.setup();
    await openWorkspace();
    await screen.findByText("Staff get 20 days.");

    expect(tab(/^Answers$/)).toHaveAttribute("aria-selected", "true");
    expect(api.count(FILE_LINK)).toBe(0); // nothing downloaded yet on a phone

    await user.click(screen.getByRole("button", { name: "Open page 10, section 4.1" }));

    expect(tab(/^Page 10$/)).toHaveAttribute("aria-selected", "true");
    await waitFor(() => expect(pageShown()).toBe("10"));
    await waitFor(() => expect(screen.getByText(/^Full time staff/)).toHaveClass("pin-passage"));
    expect(api.count(FILE)).toBe(1);
  });

  it("shows one mark per page for a sentence citing several sections there, which marks every passage", async () => {
    desktop();
    pagesWith({ 8: ["3.1 Salary", "Salaries are paid monthly on the 25th.", "3.3 Allowances", "A transport allowance of 40,000 naira."] });
    const salary = cite("S1", { page_start: 8, page_end: 8, section_number: "3.1", snippet: "Salaries are paid monthly on the 25th." });
    const allowances = cite("S2", { page_start: 8, page_end: 8, section_number: "3.3", snippet: "A transport allowance of 40,000 naira." });
    const pension = cite("S3", { page_start: 9, page_end: 9, section_number: "3.5", snippet: "Page 9 text." });
    workspaceApi([conversation(CONV, "Pay")], {
      [CONV]: [question("Pay?"), answer("Pay is monthly, with allowances and a pension. [S1][S2][S3]", { citations: [salary, allowances, pension] })],
    }, viewerRoutes);
    const user = userEvent.setup();
    await openWorkspace();
    const sentence = await screen.findByText("Pay is monthly, with allowances and a pension.");

    const row = sentence.closest("div")!;
    const marks = within(row as HTMLElement).getAllByRole("button");
    expect(marks.map((mark) => mark.getAttribute("aria-label"))).toEqual([
      "Open page 8, sections 3.1 and 3.3",
      "Open page 9, section 3.5",
    ]);
    expect(marks[0]).toHaveTextContent("p. 8");
    expect(marks[0]).toHaveTextContent("3.1, 3.3");
    // Each section name may wrap onto its own line, but is never cut inside
    const names = Array.from(marks[0].querySelectorAll(".truncate")).map((name) => name.textContent);
    expect(names).toEqual(["3.1,", "3.3"]);

    await user.click(marks[0]);

    await waitFor(() => expect(pageShown()).toBe("8"));
    await waitFor(() => expect(screen.getAllByTestId("passage-bracket")).toHaveLength(2));
    expect(screen.getByText("Salaries are paid monthly on the 25th.")).toHaveClass("pin-passage");
    expect(screen.getByText("A transport allowance of 40,000 naira.")).toHaveClass("pin-passage");
    expect(marks[0]).toHaveAttribute("aria-pressed", "true");
  });

  it("opens the first page of a range", async () => {
    pagesWith({});
    workspaceApi([conversation(CONV, "Leave")], {
      [CONV]: [question("Carry over?"), answer("Five days carry over [S1].", { citations: [cite("S1", { page_start: 11, page_end: 12 })] })],
    }, viewerRoutes);
    const user = userEvent.setup();
    await openWorkspace();

    await user.click(await screen.findByRole("button", { name: "Open pages 11 to 12, section 4.1" }));

    await waitFor(() => expect(pageShown()).toBe("11"));
  });

  it("Ask about this page fills the box without sending, back on the Answers tab", async () => {
    pagesWith({});
    const api = workspaceApi([conversation(CONV, "Leave")], { [CONV]: [question("Leave?"), answer("Staff get 20 days [S1].")] }, viewerRoutes);
    const user = userEvent.setup();
    await openWorkspace();
    await user.click(await screen.findByRole("button", { name: "Open page 10, section 4.1" }));
    await waitFor(() => expect(pageShown()).toBe("10"));

    await user.click(screen.getByRole("button", { name: "Ask about this page" }));

    expect(tab(/^Answers$/)).toHaveAttribute("aria-selected", "true");
    expect(box()).toHaveValue("What does page 10 say?");
    await waitFor(() => expect(box()).toHaveFocus());
    expect(api.count(`POST /conversations/${CONV}/messages`)).toBe(0);
  });

  it("switches tabs with the arrow keys", async () => {
    pagesWith({});
    workspaceApi([conversation(CONV, "Leave")], {}, viewerRoutes);
    const user = userEvent.setup();
    await openWorkspace();

    tab(/^Answers$/).focus();
    await user.keyboard("{ArrowRight}");

    expect(tab(/^Page/)).toHaveAttribute("aria-selected", "true");
    expect(tab(/^Page/)).toHaveFocus();
    await user.keyboard("{ArrowLeft}");
    expect(tab(/^Answers$/)).toHaveAttribute("aria-selected", "true");
  });

  it("on a wide screen has no tabs, and downloads the PDF when the workspace opens", async () => {
    desktop();
    pagesWith({});
    const api = workspaceApi([conversation(CONV, "Leave")], {}, viewerRoutes);

    await openWorkspace();

    expect(screen.queryByRole("tablist")).toBeNull();
    await waitFor(() => expect(pageShown()).toBe("1"));
    expect(api.count(FILE)).toBe(1);
    expect(screen.getByRole("region", { name: "PDF viewer" })).toBeInTheDocument();
  });
});

describe("a document prepared with an earlier model", () => {
  const STALE = "This document was prepared with an earlier model, so it can't be searched for answers yet. Try again from the library to prepare it again.";

  it("says so when it opens, with a way to the library", async () => {
    workspaceApi([conversation(CONV, "Leave")], {}, {
      [`GET /documents/${DOC}`]: { status: 200, body: { ...document, needs_reembedding: true } },
    });

    await openWorkspace();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(STALE);
    expect(within(alert).getByRole("link", { name: "Go to the library" })).toHaveAttribute("href", "/library");
  });

  it("explains a 409 embedding_model_changed and keeps the question", async () => {
    workspaceApi([conversation(CONV, "Leave")], {}, {
      [`POST /conversations/${CONV}/messages`]: {
        status: 409,
        body: errorBody("embedding_model_changed", "This document was prepared with an embedding model Pinpage no longer uses."),
      },
    });
    await openWorkspace();

    await type("How many days of leave?");

    expect(await screen.findByRole("alert")).toHaveTextContent(STALE);
    expect(box()).toHaveValue("How many days of leave?");
  });
});

// --- Finding your way ---------------------------------------------------------------------------------

describe("finding your way", () => {
  const OVERVIEW = `GET /documents/${DOC}/overview`;
  const RETRY = `POST /documents/${DOC}/overview/retry`;
  const MESSAGES = `POST /conversations/${CONV}/messages`;
  const pay = { page_start: 15, page_end: 15, section_number: "5.1", section_title: "Salary" };
  const questions = [
    "How many days of annual leave do new staff get?",
    "When are salaries paid?",
    "How much notice must staff give?",
    "Who approves flexible working?",
    "How long is probation?",
    "What is the pension contribution?",
  ];
  const READY: Overview = {
    status: "ready",
    points: [
      { text: "New staff get 20 days of annual leave.", citations: [cite("S1")] },
      { text: "Salaries are paid on the 25th of each month.", citations: [cite("S1", pay)] },
    ],
    sections: [
      { number: "4", title: "Leave", start_page: 10, text: "Annual, sick and family leave.", citations: [cite("S1")] },
      { number: "5", title: "Pay", start_page: 15, text: "Salary dates, pension and expenses.", citations: [cite("S1", pay)] },
    ],
    questions,
    error_code: null,
  };
  const WRITING: Overview = { ...MISSING, status: "writing" };
  const UNAVAILABLE: Overview = { ...MISSING, status: "unavailable", error_code: "ai_unavailable" };
  const viewerRoutes = {
    [`GET /documents/${DOC}/file`]: { status: 200, body: { url: "https://r2.example.com/bucket/handbook.pdf?sig=1", expires_in: 300 } },
    "GET /bucket/handbook.pdf": { status: 200, raw: new TextEncoder().encode("%PDF-1.7 sample") },
  };
  const heading = () => screen.queryByRole("heading", { name: "What this handbook covers" });
  const tab = (name: RegExp) => screen.getByRole("tab", { name });
  const rawBox = () => window.document.getElementById("question") as HTMLTextAreaElement;

  function desktop() {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: true, media: query, addEventListener: () => undefined, removeEventListener: () => undefined,
    }));
  }

  describe("the overview at the top of a new conversation", () => {
    it("shows its points with their marks, and See each section reveals the section lines", async () => {
      workspaceApi([], {}, { [OVERVIEW]: { status: 200, body: READY } });
      const user = userEvent.setup();
      await openWorkspace();

      expect(await screen.findByRole("heading", { name: "What this handbook covers" })).toBeInTheDocument();
      expect(screen.getByText("New staff get 20 days of annual leave.")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Open page 15, section 5.1" })).toHaveTextContent("p. 15");
      // The page's heading comes first, the overview below it
      const headings = screen.getAllByRole("heading").map((h) => h.textContent);
      expect(headings.indexOf("Ask Lantern Hill handbook a question")).toBeLessThan(headings.indexOf("What this handbook covers"));

      const toggle = screen.getByRole("button", { name: "See each section" });
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByText("Annual, sick and family leave.")).not.toBeVisible();

      await user.click(toggle);

      expect(toggle).toHaveAttribute("aria-expanded", "true");
      expect(toggle).toHaveTextContent("Hide the sections");
      expect(screen.getByText("Annual, sick and family leave.")).toBeVisible();
      expect(screen.getByText("5 Pay")).toHaveClass("font-semibold");
      expect(screen.getAllByRole("button", { name: "Open page 15, section 5.1" })).toHaveLength(2);

      await user.click(toggle);
      expect(toggle).toHaveTextContent("See each section");
      expect(screen.queryByText("Annual, sick and family leave.")).not.toBeVisible();
    });

    it("a point's mark opens its page, on a phone in the Page tab", async () => {
      setPdfPages(Array.from({ length: 24 }, (_, i) => [`Page ${i + 1} text.`]));
      workspaceApi([], {}, { [OVERVIEW]: { status: 200, body: READY }, ...viewerRoutes });
      const user = userEvent.setup();
      await openWorkspace();

      const mark = await screen.findByRole("button", { name: "Open page 15, section 5.1" });
      await user.click(mark);

      expect(tab(/^Page 15$/)).toHaveAttribute("aria-selected", "true");
      await waitFor(() => expect(window.document.querySelector(".react-pdf__Page")?.getAttribute("data-page-number")).toBe("15"));
    });

    it("isn't shown once the conversation has questions", async () => {
      workspaceApi([conversation(CONV, "Leave")], { [CONV]: [question("Leave?"), answer("Staff get 20 days [S1].")] }, {
        [OVERVIEW]: { status: 200, body: READY },
      });
      await openWorkspace();

      await screen.findByText("Staff get 20 days.");
      expect(heading()).toBeNull();
      expect(screen.queryByText("New staff get 20 days of annual leave.")).toBeNull();
    });
  });

  describe("You could ask", () => {
    it("shows the handbook's own first 4 questions, More questions the rest, and a click fills the box unsent", async () => {
      const api = workspaceApi([], {}, { [OVERVIEW]: { status: 200, body: READY } });
      const user = userEvent.setup();
      await openWorkspace();

      const list = await screen.findByRole("list", { name: "You could ask" });
      expect(within(list).getAllByRole("button").map((b) => b.textContent)).toEqual(questions.slice(0, 4));
      expect(screen.queryByRole("button", { name: "Summarise section 4" })).toBeNull(); // the generic ones are replaced
      expect(screen.queryByRole("button", { name: questions[4] })).toBeNull();

      const more = screen.getByRole("button", { name: "More questions" });
      expect(more).toHaveAttribute("aria-expanded", "false");
      expect(more).toHaveAttribute("aria-controls", "more-questions");

      await user.click(more);

      expect(more).toHaveAttribute("aria-expanded", "true");
      expect(more).toHaveTextContent("Fewer questions");
      expect(screen.getByRole("button", { name: questions[4] })).toBeVisible();
      expect(screen.getByRole("button", { name: questions[5] })).toBeVisible();

      await user.click(screen.getByRole("button", { name: questions[5] }));
      expect(box()).toHaveValue(questions[5]);
      expect(box()).toHaveFocus();
      expect(api.count(`POST /documents/${DOC}/conversations`)).toBe(0);

      await user.click(screen.getByRole("button", { name: "Fewer questions" }));
      expect(screen.queryByRole("button", { name: questions[4] })).toBeNull();
    });

    it("has no More questions button for 4 or fewer", async () => {
      workspaceApi([], {}, { [OVERVIEW]: { status: 200, body: { ...READY, questions: questions.slice(0, 4) } } });
      await openWorkspace();

      await screen.findByRole("button", { name: questions[3] });
      expect(screen.queryByRole("button", { name: "More questions" })).toBeNull();
    });

    it.each([
      ["writing", WRITING],
      ["unavailable", UNAVAILABLE],
      ["missing", MISSING],
      ["ready without questions", { ...READY, questions: [] }],
    ])("keeps the generic questions when the overview is %s", async (_, body) => {
      workspaceApi([], {}, { [OVERVIEW]: { status: 200, body } });
      await openWorkspace();

      expect(await screen.findByRole("button", { name: "Summarise section 4" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "What does page 10 say?" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "More questions" })).toBeNull();
    });
  });

  describe("an overview that is being written", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const settle = () => act(() => vi.advanceTimersByTimeAsync(0));
    const tick = () => act(() => vi.advanceTimersByTimeAsync(POLL_MS));
    async function open() {
      renderApp(`/documents/${DOC}`);
      for (let i = 0; i < 6; i++) await settle();
    }

    it("shows the waiting line and checks again until it's ready", async () => {
      const api = workspaceApi([], {}, { [OVERVIEW]: [{ status: 200, body: WRITING }, { status: 200, body: WRITING }, { status: 200, body: READY }] });
      await open();

      expect(heading()).toBeInTheDocument();
      expect(screen.getByText("Writing an overview…").closest("[role=status]")).toBeInTheDocument();
      expect(api.count(OVERVIEW)).toBe(1);

      await tick();
      expect(api.count(OVERVIEW)).toBe(2);
      expect(screen.getByText("Writing an overview…")).toBeInTheDocument();

      await tick();
      expect(api.count(OVERVIEW)).toBe(3);
      expect(screen.getByText("New staff get 20 days of annual leave.")).toBeInTheDocument();
      expect(screen.queryByText("Writing an overview…")).toBeNull();
      expect(screen.getByText("The overview is ready.")).toBeInTheDocument(); // read out

      await tick();
      expect(api.count(OVERVIEW)).toBe(3); // ready: no more checks
    });

    it("stops after 3 failed checks in a row, and Try again fetches it again", async () => {
      const api = workspaceApi([], {}, {
        [OVERVIEW]: [
          { status: 200, body: WRITING }, { status: 500 }, { status: 500 }, { status: 500 }, { status: 200, body: READY },
        ],
      });
      await open();

      for (let i = 0; i < 3; i++) await tick();
      expect(api.count(OVERVIEW)).toBe(4);
      expect(screen.getByText("An overview of this handbook isn't ready.")).toBeInTheDocument();
      await tick();
      expect(api.count(OVERVIEW)).toBe(4); // stopped

      await act(async () => screen.getByRole("button", { name: "Try again" }).click());
      for (let i = 0; i < 3; i++) await settle();

      expect(api.count(OVERVIEW)).toBe(5);
      expect(api.count(RETRY)).toBe(0); // fetched again, not rewritten
      expect(screen.getByText("New staff get 20 days of annual leave.")).toBeInTheDocument();
    });

    it("says it's still writing after 5 minutes of checks, and Check again checks", async () => {
      const api = workspaceApi([], {}, { [OVERVIEW]: { status: 200, body: WRITING } });
      await open();

      for (let i = 0; i <= OVERVIEW_MAX_POLLS; i++) await tick();

      expect(api.count(OVERVIEW)).toBe(OVERVIEW_MAX_POLLS + 1);
      expect(screen.getByText("Still writing the overview.")).toBeInTheDocument();
      expect(screen.queryByText("Writing an overview…")).toBeNull();

      await act(async () => screen.getByRole("button", { name: "Check again" }).click());
      for (let i = 0; i < 3; i++) await settle();

      expect(api.count(OVERVIEW)).toBe(OVERVIEW_MAX_POLLS + 2);
      expect(screen.getByText("Writing an overview…")).toBeInTheDocument();
    });
  });

  describe("an overview that is unavailable or missing", () => {
    it.each([["unavailable", UNAVAILABLE], ["missing", MISSING]])(
      "%s: a plain line, and Try again writes it again",
      async (_, body) => {
        const api = workspaceApi([], {}, { [OVERVIEW]: { status: 200, body }, [RETRY]: { status: 202, body: WRITING } });
        const user = userEvent.setup();
        await openWorkspace();

        expect((await screen.findByText("An overview of this handbook isn't ready.")).closest("p")).toHaveClass("text-ink-muted");
        expect(heading()).toBeNull();

        await user.click(screen.getByRole("button", { name: "Try again" }));

        expect(api.count(RETRY)).toBe(1);
        expect(await screen.findByText("Writing an overview…")).toBeInTheDocument();
        expect(screen.queryByText("An overview of this handbook isn't ready.")).toBeNull();
      },
    );

    it("fetches it again when the retry is refused because it changed meanwhile", async () => {
      const api = workspaceApi([], {}, {
        [OVERVIEW]: [{ status: 200, body: UNAVAILABLE }, { status: 200, body: READY }],
        [RETRY]: { status: 409, body: errorBody("overview_retry_not_allowed", "Only an overview that is unavailable or missing can be written again.") },
      });
      const user = userEvent.setup();
      await openWorkspace();

      await user.click(await screen.findByRole("button", { name: "Try again" }));

      expect(await screen.findByText("New staff get 20 days of annual leave.")).toBeInTheDocument();
      expect(api.count(OVERVIEW)).toBe(2);
    });

    it("keeps the line and says what went wrong when the retry fails", async () => {
      workspaceApi([], {}, {
        [OVERVIEW]: { status: 200, body: UNAVAILABLE },
        [RETRY]: { status: 500 },
      });
      const user = userEvent.setup();
      await openWorkspace();

      await user.click(await screen.findByRole("button", { name: "Try again" }));

      expect(await screen.findByRole("alert")).toHaveTextContent("Pinpage had a problem on its side. Try again in a moment.");
      expect(screen.getByText("An overview of this handbook isn't ready.")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
    });

    it("offers no Try again for a document that needs preparing again, whose notice stays up", async () => {
      workspaceApi([], {}, {
        [`GET /documents/${DOC}`]: { status: 200, body: { ...document, needs_reembedding: true } },
        [OVERVIEW]: { status: 200, body: UNAVAILABLE },
      });
      await openWorkspace();

      await screen.findByRole("button", { name: "Summarise section 4" }); // conversations and sections loaded
      expect(screen.getByRole("alert")).toHaveTextContent("prepared with an earlier model");
      expect(screen.queryByText("An overview of this handbook isn't ready.")).toBeNull();
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    });
  });

  describe("a broad answer", () => {
    it("looks like any answer, a mark on each line, and the usage line keeps its count", async () => {
      const broad = answer("New staff get 20 days of annual leave. [S1]\nSalaries are paid on the 25th. [S2]", {
        mode: "overview",
        citations: [cite("S1"), cite("S2", pay)],
      });
      workspaceApi([conversation(CONV, "Key points")], { [CONV]: [] }, { [MESSAGES]: { status: 201, body: broad } });
      await openWorkspace();
      await waitFor(() => expect(usageLine()).toHaveTextContent("12 of 20 questions left today"));

      await type("What are the most important things in this handbook?");

      const sheet = await screen.findByText("Salaries are paid on the 25th.");
      expect(sheet.closest("[data-mode]")).toHaveAttribute("data-mode", "overview");
      expect(screen.getByRole("button", { name: "Open page 10, section 4.1" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Open page 15, section 5.1" })).toBeInTheDocument();
      await waitFor(() => expect(usageLine()).toHaveTextContent("12 of 20 questions left today"));
    });
  });

  describe("not found, with the closest sections", () => {
    const NOT_FOUND = "I couldn't find this in the document. Try rephrasing, or ask about a specific section.";
    const notFound = (closest: Message["closest_sections"]) =>
      answer(NOT_FOUND, { outcome: "not_found", citations: [], closest_sections: closest });
    const closest = [
      { number: "4", title: "Leave policy", page: 10 },
      { number: null, title: "Benefits", page: 16 },
    ];

    it("lists them under the sentence as ballpoint buttons", async () => {
      workspaceApi([conversation(CONV, "Gym")], { [CONV]: [question("Is there a gym?"), notFound(closest)] });
      await openWorkspace();

      const list = await screen.findByRole("list", { name: "Closest sections:" });
      const buttons = within(list).getAllByRole("button");
      expect(buttons.map((b) => b.textContent)).toEqual(["4 Leave policy, p. 10", "Benefits, p. 16"]);
      expect(buttons[0]).toHaveAccessibleName("Open page 10 and ask for a summary of section 4");
      expect(buttons[1]).toHaveAccessibleName("Open page 16 and ask for a summary of Benefits");
      expect(buttons[0]).toHaveClass("text-ballpoint");
      expect(screen.getByText("No page")).toBeInTheDocument();
    });

    it("on a phone, a click opens that page in the Page tab and fills the box unsent", async () => {
      setPdfPages(Array.from({ length: 24 }, (_, i) => [`Page ${i + 1} text.`]));
      const api = workspaceApi([conversation(CONV, "Gym")], { [CONV]: [question("Is there a gym?"), notFound(closest)] }, viewerRoutes);
      const user = userEvent.setup();
      await openWorkspace();

      await user.click(await screen.findByRole("button", { name: "Open page 10 and ask for a summary of section 4" }));

      expect(tab(/^Page 10$/)).toHaveAttribute("aria-selected", "true");
      await waitFor(() => expect(window.document.querySelector(".react-pdf__Page")?.getAttribute("data-page-number")).toBe("10"));
      expect(rawBox()).toHaveValue("Summarise section 4");
      expect(rawBox()).not.toHaveFocus(); // no keyboard over the page
      expect(api.count(MESSAGES)).toBe(0);

      await user.click(tab(/^Answers$/));
      expect(box()).toHaveValue("Summarise section 4");
    });

    it("on a wide screen, a click shows the page and puts the summary in the focused box", async () => {
      desktop();
      setPdfPages(Array.from({ length: 24 }, (_, i) => [`Page ${i + 1} text.`]));
      const api = workspaceApi([conversation(CONV, "Gym")], { [CONV]: [question("Is there a gym?"), notFound(closest)] }, viewerRoutes);
      const user = userEvent.setup();
      await openWorkspace();

      await user.click(await screen.findByRole("button", { name: "Open page 16 and ask for a summary of Benefits" }));

      await waitFor(() => expect(window.document.querySelector(".react-pdf__Page")?.getAttribute("data-page-number")).toBe("16"));
      expect(box()).toHaveValue("Summarise Benefits");
      expect(box()).toHaveFocus();
      expect(api.count(MESSAGES)).toBe(0);
    });

    it.each([[null], [[]]])("shows no list when there are none (%j)", async (none) => {
      workspaceApi([conversation(CONV, "Gym")], { [CONV]: [question("Is there a gym?"), notFound(none)] });
      await openWorkspace();

      await screen.findByText(NOT_FOUND);
      expect(screen.queryByText("Closest sections:")).toBeNull();
    });
  });
});

describe("an overview line's marks", () => {
  it("shows one mark per page, the first citation there", async () => {
    const { onePerPage } = await import("../answer");
    const heading = cite("S1", { section_number: "4", section_title: "Leave" });
    const later = cite("S2", { section_number: "4.2" });
    const range = cite("S3", { page_start: 10, page_end: 11, section_number: "4.4" });
    const next = cite("S4", { page_start: 11, page_end: 11, section_number: "4.5" });

    expect(onePerPage([heading, later, range, next])).toEqual([heading, next]);
    expect(onePerPage([])).toEqual([]);
  });
});


describe("worked-out answers", () => {
  const annual = cite("S1");
  const carry = cite("S2", { page_start: 11, page_end: 11, section_number: "4.3", section_title: "Carry over" });

  it("numbers each step, labels and mutes the facts from the question, and rules off the result with its label", async () => {
    const worked = answer(
      [
        "You'll get 10 days of annual leave this leave year. [S1]",
        "Rule: Joiners get leave in proportion to complete months worked. [S1]",
        "From your question: You start on 1 March: 6 complete months.",
        "Step: 20 × 6 ÷ 12 = 10 [S1]",
        "Worked out from 4.1 Annual leave: 10 days of annual leave. [S1]",
      ].join("\n"),
      { mode: "worked", citations: [annual] },
    );
    workspaceApi([conversation(CONV, "Leave")], { [CONV]: [question("I start on 1 March. How much leave?"), worked] });
    await openWorkspace();

    const step = await screen.findByText("20 × 6 ÷ 12 = 10", { exact: false });
    expect(step).toHaveTextContent("Step 1: 20 × 6 ÷ 12 = 10");
    expect(step).toHaveClass("tabular");
    expect(screen.queryByText(/^Rule:/)).toBeNull(); // the prefixes are the sheet's, not shown as text
    const fact = screen.getByText("You start on 1 March: 6 complete months.", { exact: false });
    expect(fact).toHaveTextContent("From your question: You start on 1 March: 6 complete months.");
    expect(fact).toHaveClass("text-ink-muted");
    expect(within(fact).getByText("From your question:")).toHaveClass("font-semibold");
    expect(screen.queryByText(/Given/)).toBeNull();

    const result = screen.getByText("10 days of annual leave.", { exact: false });
    expect(result).toHaveClass("font-semibold");
    expect(within(result).getByText("Worked out from 4.1 Annual leave")).toHaveClass("text-ink-muted");
    const ruled = result.closest("[data-worked=conclusion]")!;
    expect(ruled.querySelector(".border-t.border-ink")).not.toBeNull();
    // Its marks are in the margin like any other line's
    expect(within(ruled as HTMLElement).getByRole("button", { name: "Open page 10, section 4.1" })).toBeInTheDocument();
  });

  it("says plainly what the document doesn't cover, with no result", async () => {
    const uncovered = answer(
      [
        "The handbook sets a 40 hour week but doesn't say how overtime is paid. [S1]",
        "Rule: Full time staff work 40 hours a week. [S1]",
        "From your question: You work 45 hours a week.",
        "Not covered: The handbook doesn't mention overtime or how it is paid.",
      ].join("\n"),
      { mode: "worked", citations: [cite("S1", { section_number: "2.1", section_title: "Standard working hours" })] },
    );
    workspaceApi([conversation(CONV, "Overtime")], { [CONV]: [question("I work 45 hours. Overtime pay?"), uncovered] });
    await openWorkspace();

    const line = await screen.findByText("The handbook doesn't mention overtime or how it is paid.", { exact: false });
    expect(within(line).getByText("Not covered:")).toHaveClass("font-semibold");
    expect(window.document.querySelector("[data-worked=conclusion]")).toBeNull();
  });

  it("shows the line for steps that couldn't be checked in muted ink", async () => {
    const unchecked = answer(
      "You'll get about 10 days. [S1]\nRule: Joiners get leave in proportion. [S2]\nPinpage couldn't check every step, so there's no worked-out total.",
      { mode: "worked", citations: [annual, carry] },
    );
    workspaceApi([conversation(CONV, "Leave")], { [CONV]: [question("I start in March. Leave?"), unchecked] });
    await openWorkspace();

    expect(await screen.findByText("Pinpage couldn't check every step, so there's no worked-out total.")).toHaveClass("text-ink-muted");
    expect(window.document.querySelector("[data-worked=conclusion]")).toBeNull();
  });

  it("a second-chance answer shows what was searched for", async () => {
    const restated = answer("Full time staff get 20 days of annual leave. [S1]", {
      retrieval_query: "How many days of annual leave do I get?",
    });
    workspaceApi([conversation(CONV, "Leave")], { [CONV]: [question("how many day of anual leave do i get"), restated] });
    await openWorkspace();

    expect(await screen.findByText("Searched for: How many days of annual leave do I get?")).toHaveClass("text-ink-muted");
  });
});
