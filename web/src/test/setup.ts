import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, vi } from "vitest";
import { resetPdf } from "./reactPdfMock";

// react-pdf (pdf.js, its worker and canvas) is never loaded in tests
vi.mock("react-pdf", () => import("./reactPdfMock"));

// No test may reach a real API: fetch fails unless a test replaces it
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("fetch is not allowed in tests: mock it"))));
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  resetPdf();
  vi.unstubAllGlobals();
});
