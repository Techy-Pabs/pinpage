import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { errorBody, mockApi } from "../test/helpers";
import { renders, setPdfPages } from "../test/reactPdfMock";
import { MIN_WIDTH_CHANGE, PdfViewer, type ViewerTarget } from "./PdfViewer";

const DOC = "11111111-1111-4111-8111-111111111111";
const LINK_PATH = `GET /documents/${DOC}/file`;
const FILE_PATH = "GET /pinpage-dev/workspaces/w/documents/d.pdf";
const PDF = () => ({ status: 200, raw: new TextEncoder().encode("%PDF-1.7 sample") });
const link = (expires_in = 300) => ({
  status: 200,
  body: { url: "https://r2.example.com/pinpage-dev/workspaces/w/documents/d.pdf?X-Amz-Signature=abc", expires_in },
});

const PAGES = [
  ["Welcome to Lantern Hill."],
  ["Your first weeks."],
  ["4.1 Annual leave", "Full time staff are entitled to 20 working days of paid", "annual leave in each leave year."],
  ["4.2 Sick leave", "Tell your manager before 10am on your first day of sickness."],
];

function viewer(props: Partial<Parameters<typeof PdfViewer>[0]> = {}) {
  const onAskAboutPage = vi.fn();
  const view = render(
    <PdfViewer documentId={DOC} pageCount={4} load target={null} onAskAboutPage={onAskAboutPage} {...props} />,
  );
  return { ...view, onAskAboutPage };
}

const pageShown = () => document.querySelector(".react-pdf__Page")?.getAttribute("data-page-number");

describe("the PDF viewer", () => {
  it("downloads the PDF from the signed link, without the login token, and shows page 1", async () => {
    sessionStorage.setItem("pinpage.token", "tok");
    setPdfPages(PAGES);
    const api = mockApi({ [LINK_PATH]: link(), [FILE_PATH]: PDF() });

    viewer();

    expect(await screen.findByText("Welcome to Lantern Hill.")).toBeInTheDocument();
    const download = api.calls.find((call) => call.path.endsWith(".pdf"))!;
    expect(download.init.headers).toBeUndefined();
    expect(api.calls.find((call) => call.path.endsWith("/file"))!.init.headers).toHaveProperty("Authorization", "Bearer tok");
    expect(screen.getByRole("textbox", { name: "Page" })).toHaveValue("1");
    expect(screen.getByText("of 4")).toBeInTheDocument();
  });

  it("waits to download until it is wanted", async () => {
    const api = mockApi({ [LINK_PATH]: link(), [FILE_PATH]: PDF() });

    const view = viewer({ load: false });
    await act(async () => undefined);
    expect(api.calls).toHaveLength(0);

    view.rerender(<PdfViewer documentId={DOC} pageCount={4} load target={null} onAskAboutPage={() => undefined} />);
    await waitFor(() => expect(api.count(FILE_PATH)).toBe(1));
  });

  it("moves between pages with the buttons and the page number", async () => {
    setPdfPages(PAGES);
    mockApi({ [LINK_PATH]: link(), [FILE_PATH]: PDF() });
    const user = userEvent.setup();
    viewer();
    await screen.findByText("Welcome to Lantern Hill.");

    expect(screen.getByRole("button", { name: "Previous page" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Next page" }));
    expect(pageShown()).toBe("2");

    const field = screen.getByRole("textbox", { name: "Page" });
    await user.clear(field);
    await user.type(field, "4{Enter}");
    expect(pageShown()).toBe("4");
    expect(screen.getByRole("button", { name: "Next page" })).toBeDisabled();

    await user.clear(field);
    await user.type(field, "9{Enter}"); // past the end: the last page
    expect(field).toHaveValue("4");
    await user.clear(field);
    await user.type(field, "0{Enter}"); // before the start: the first page
    expect(pageShown()).toBe("1");
  });

  it("opens a mark's page and marks the cited passage", async () => {
    setPdfPages(PAGES);
    mockApi({ [LINK_PATH]: link(), [FILE_PATH]: PDF() });
    const target: ViewerTarget = {
      page: 3, snippets: ["Full time staff are entitled to 20 working days of paid annual leave in each…"], id: 1,
    };

    viewer({ target });

    await waitFor(() => expect(pageShown()).toBe("3"));
    await waitFor(() => expect(screen.getByText(/^Full time staff/)).toHaveClass("pin-passage"));
    expect(screen.getByText("annual leave in each leave year.")).toHaveClass("pin-passage");
    expect(screen.getByText("4.1 Annual leave")).not.toHaveClass("pin-passage");
    expect(screen.getByTestId("passage-bracket")).toBeInTheDocument();
  });

  it("opens the page without marking anything when the passage can't be found", async () => {
    setPdfPages(PAGES);
    mockApi({ [LINK_PATH]: link(), [FILE_PATH]: PDF() });

    viewer({ target: { page: 4, snippets: ["Probation lasts six months from your start date."], id: 1 } });

    expect(await screen.findByText("Page 4 is open. The quoted passage couldn't be pinpointed on it.")).toBeInTheDocument();
    expect(pageShown()).toBe("4");
    expect(document.querySelector(".pin-passage")).toBeNull();
    expect(screen.queryByTestId("passage-bracket")).toBeNull();
  });

  it("marks every passage a combined mark cites on the page, each with its own bracket", async () => {
    setPdfPages(PAGES);
    mockApi({ [LINK_PATH]: link(), [FILE_PATH]: PDF() });

    viewer({
      target: {
        page: 3,
        snippets: ["Full time staff are entitled to 20 working days of paid", "annual leave in each leave year."],
        id: 1,
      },
    });

    await waitFor(() => expect(screen.getAllByTestId("passage-bracket")).toHaveLength(2));
    expect(screen.getByText(/^Full time staff/)).toHaveClass("pin-passage");
    expect(screen.getByText("annual leave in each leave year.")).toHaveClass("pin-passage");
    expect(screen.getByText("4.1 Annual leave")).not.toHaveClass("pin-passage");
    expect(screen.getByText("The 2 cited passages are marked on this page.")).toBeInTheDocument();
  });

  it("says how many of a combined mark's passages couldn't be found", async () => {
    setPdfPages(PAGES);
    mockApi({ [LINK_PATH]: link(), [FILE_PATH]: PDF() });

    viewer({ target: { page: 3, snippets: ["annual leave in each leave year.", "Probation lasts six months from your start."], id: 1 } });

    expect(
      await screen.findByText("Page 3 is open. 1 of the 2 quoted passages couldn't be pinpointed on it."),
    ).toBeInTheDocument();
    expect(screen.getAllByTestId("passage-bracket")).toHaveLength(1);
    expect(screen.getByText("annual leave in each leave year.")).toHaveClass("pin-passage");
  });

  it("asks about the page it shows", async () => {
    setPdfPages(PAGES);
    mockApi({ [LINK_PATH]: link(), [FILE_PATH]: PDF() });
    const user = userEvent.setup();
    const { onAskAboutPage } = viewer({ target: { page: 2, snippets: [], id: 1 } });
    await waitFor(() => expect(pageShown()).toBe("2"));

    await user.click(screen.getByRole("button", { name: "Ask about this page" }));

    expect(onAskAboutPage).toHaveBeenCalledWith(2);
  });
});

describe("the signed link", () => {
  it("is replaced when storage says it expired, keeping the page and the marked passage", async () => {
    setPdfPages(PAGES);
    const api = mockApi({
      [LINK_PATH]: [link(), link()],
      [FILE_PATH]: [{ status: 403, raw: "<Error>Request has expired</Error>" }, PDF()],
    });

    viewer({ target: { page: 3, snippets: ["Full time staff are entitled to 20 working days of paid"], id: 1 } });

    await waitFor(() => expect(screen.getByText(/^Full time staff/)).toHaveClass("pin-passage"));
    expect(api.count(LINK_PATH)).toBe(2);
    expect(api.count(FILE_PATH)).toBe(2);
    expect(pageShown()).toBe("3");
  });

  it("is fetched again before downloading when it is about to expire", async () => {
    setPdfPages(PAGES);
    const api = mockApi({
      [LINK_PATH]: link(20), // inside the 30 second margin
      [FILE_PATH]: [{ status: 500, raw: "" }, PDF()],
    });
    const user = userEvent.setup();
    viewer();

    await user.click(await screen.findByRole("button", { name: "Try again" }));

    expect(await screen.findByText("Welcome to Lantern Hill.")).toBeInTheDocument();
    expect(api.count(LINK_PATH)).toBe(2);
  });

  it("says the PDF couldn't be downloaded when a fresh link fails too", async () => {
    const api = mockApi({ [LINK_PATH]: link(), [FILE_PATH]: { status: 403, raw: "" } });

    viewer();

    expect(await screen.findByText("The PDF couldn't be downloaded. Check your connection and try again.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(api.count(LINK_PATH)).toBe(2); // one refresh, no loop
  });

  it("says when storage can't give a link", async () => {
    mockApi({ [LINK_PATH]: { status: 502, body: errorBody("storage_error", "File storage is unavailable. Please try again.") } });

    viewer();

    expect(await screen.findByText("The PDF couldn't be fetched from storage. Try again in a moment.")).toBeInTheDocument();
  });

  it("says when the download itself fails", async () => {
    mockApi({
      [LINK_PATH]: link(),
      [FILE_PATH]: () => {
        throw new TypeError("Failed to fetch");
      },
    });

    viewer();

    expect(await screen.findByText(/The PDF couldn't be downloaded/)).toBeInTheDocument();
  });
});

describe("fitting the page to the column", () => {
  /** A ResizeObserver the test drives: report(width) is what the browser would send. */
  function controlledResize() {
    let callback: ResizeObserverCallback = () => undefined;
    let target: Element | null = null;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: ResizeObserverCallback) {
          callback = cb;
        }
        observe(element: Element) {
          target = element;
        }
        unobserve() {}
        disconnect() {}
      },
    );
    return {
      frame: () => target as HTMLElement,
      report: (width: number) =>
        act(async () => callback([{ target: target!, contentRect: { width } } as unknown as ResizeObserverEntry], {} as ResizeObserver)),
    };
  }

  it("keeps the scrollbar's space, so a scrollbar appearing can't narrow the page", async () => {
    const resize = controlledResize();
    mockApi({ [LINK_PATH]: link(), [FILE_PATH]: PDF() });
    viewer();

    await screen.findByText("A sample page.");
    expect(resize.frame()).toHaveClass("overflow-y-auto", "[scrollbar-gutter:stable]");
  });

  it("doesn't re-render the page while the width stays steady, or moves by a few pixels", async () => {
    const resize = controlledResize();
    mockApi({ [LINK_PATH]: link(), [FILE_PATH]: PDF() });
    viewer();
    await screen.findByText("A sample page.");

    await resize.report(420);
    const settled = renders.length;
    expect(renders.at(-1)).toEqual({ page: 1, width: 396 }); // 420 less the page's padding

    for (const width of [420, 420.4, 418, 421, 420, 417 + MIN_WIDTH_CHANGE - 1]) await resize.report(width);
    expect(renders.length).toBe(settled);

    // The old loop's two widths, 15 px apart (a scrollbar), alternating: once the frame
    // keeps the gutter this can't happen, but each real change still redraws only once
    await resize.report(405);
    expect(renders.length).toBe(settled + 1);
    expect(renders.at(-1)).toEqual({ page: 1, width: 381 });
    await resize.report(405);
    await resize.report(406);
    expect(renders.length).toBe(settled + 1);
  });

  it("follows a real change in the column's width", async () => {
    const resize = controlledResize();
    mockApi({ [LINK_PATH]: link(), [FILE_PATH]: PDF() });
    viewer();
    await screen.findByText("A sample page.");

    await resize.report(520);
    await resize.report(300);

    expect(renders.at(-1)).toEqual({ page: 1, width: 276 });
  });
});
