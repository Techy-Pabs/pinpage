import type { ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import { HOME, signOut } from "../api";
import { Wordmark } from "./Wordmark";

type TopBarProps = {
  /** The open document's title, shown after the wordmark */
  title?: string;
  /** Extra controls before Library and Sign out (the phone's Sections button) */
  children?: ReactNode;
};

/** The 56 px cover bar: the wordmark, the document title when there is
    one, Library and Sign out. */
export function TopBar({ title, children }: TopBarProps) {
  const navigate = useNavigate();

  return (
    <header className="on-cover flex h-14 items-center gap-3 bg-cover px-4 text-cover-ink md:px-5">
      <Link to={HOME} className="flex h-11 shrink-0 items-center rounded-sheet px-1 text-cover-ink no-underline">
        <Wordmark />
        <span className="sr-only">, your library</span>
      </Link>
      {title && (
        <p className="min-w-0 flex-1 truncate border-l border-cover-muted/40 pl-3 text-body font-medium text-cover-ink">
          {title}
        </p>
      )}
      <nav aria-label="Account" className="ml-auto flex shrink-0 items-center gap-1">
        {children}
        {title && (
          <Link
            to={HOME}
            className="hidden h-11 items-center rounded-sheet px-3 text-body font-medium text-cover-ink underline decoration-cover-muted underline-offset-[3px] hover:decoration-cover-ink sm:inline-flex"
          >
            Library
          </Link>
        )}
        <button
          type="button"
          onClick={() => {
            signOut();
            void navigate("/sign-in", { replace: true });
          }}
          className="h-11 rounded-sheet px-3 text-body font-medium text-cover-ink underline decoration-cover-muted underline-offset-[3px] hover:decoration-cover-ink"
        >
          Sign out
        </button>
      </nav>
    </header>
  );
}
