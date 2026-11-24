import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Citation, Conversation, Message, PinpageDocument, Section } from "../api";
import { formatTime } from "../format";
import { errorBody, mockApi, renderApp, USAGE } from "../test/helpers";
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

/** The API for an open workspace: the document, its sections, these conversations, and their messages. */
function workspaceApi(
  conversations: Conversation[],
  messages: Record<string, Message[]> = {},
  extra: Routes = {},
) {
  const routes: Routes = {
    [`GET /documents/${DOC}`]: { status: 200, body: document },
    [`GET /documents/${DOC}/sections`]: { status: 200, body: sections },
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
    expect(within(sentence.parentElement!).getByText("No page")).toHaveClass("text-ink-muted");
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
