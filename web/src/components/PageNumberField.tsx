import { useState, type CSSProperties, type KeyboardEvent } from "react";

type PageNumberFieldProps = {
  page: number;
  count: number;
  onGo: (page: number) => void;
};

/** "Page [1][0] of 24": one numeric input drawn as boxed digit cells, a cell
    per digit of the page count. Enter, or leaving the field, goes to the
    page (kept within 1 to the count); Escape puts the current page back. */
export function PageNumberField({ page, count, onGo }: PageNumberFieldProps) {
  const digits = Math.max(1, String(count).length);
  const [draft, setDraft] = useState(String(page));
  // A new page from outside (the arrows, a mark) replaces the draft, in the same render
  const [shown, setShown] = useState(page);
  if (page !== shown) {
    setShown(page);
    setDraft(String(page));
  }

  function commit() {
    const wanted = Number.parseInt(draft, 10);
    if (!Number.isFinite(wanted)) {
      setDraft(String(page));
      return;
    }
    const clamped = Math.min(Math.max(1, wanted), Math.max(1, count));
    setDraft(String(clamped));
    if (clamped !== page) onGo(clamped);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter") {
      event.preventDefault();
      commit();
    } else if (event.key === "Escape") {
      setDraft(String(page));
    }
  }

  return (
    <span className="flex items-center gap-2 text-body text-ink">
      <label htmlFor="page-number">Page</label>
      <input
        id="page-number"
        type="text"
        inputMode="numeric"
        pattern="[0-9]*"
        autoComplete="off"
        maxLength={digits}
        value={draft}
        onChange={(event) => setDraft(event.target.value.replace(/\D/g, "").slice(0, digits))}
        onBlur={commit}
        onKeyDown={onKeyDown}
        aria-describedby="page-count"
        className="digit-cells rounded-none"
        style={{ "--cells": digits } as CSSProperties}
      />
      <span id="page-count" className="tabular text-ink-muted">
        of {count}
      </span>
    </span>
  );
}
