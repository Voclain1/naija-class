"use client";

// The shared detail-slideover shell: inspect one record and take quick
// actions without leaving the list. Finance transactions (#677) and the HR
// employee panel came first with hand-rolled copies; Students and
// Admissions are the next wave, so the behaviour they must all share lives
// here once:
//
// - right-side panel over the dimmed list; full-width sheet on a phone
//   (360/390px containment: min-w-0, break-words, safe-area padding, no
//   horizontal overflow), sticky header, optional sticky footer;
// - the record id lives in the query string (useSlideoverParam): refresh
//   and sharing reopen the panel, opening pushes a history entry so the
//   browser Back button closes the panel before leaving the page, and
//   Prev/Next replace that entry so Back never walks record by record;
// - focus moves into the panel on open, Tab is trapped inside it, Esc and
//   the overlay close it, and focus returns to the row that opened it;
// - the list behind keeps its filters and scroll position (the page never
//   unmounts; navigation is scroll:false).
//
// Permissions are NOT decided here: each panel lazy-loads one record from
// its existing server-gated endpoint and renders only the sections that
// response carries.

import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  useCallback,
  useEffect,
  useRef,
  type ReactNode,
} from "react";

import { Button } from "@/components/ui/button";
import { slideoverUrl } from "@/lib/slideover/detail-slideover";
import { cn } from "@/lib/utils";

/**
 * Query-string state for one slideover on a list page.
 *
 * `open(id)` pushes, so Back closes the panel. `step(id)` (Prev/Next and
 * related-record jumps) replaces, so one Back still closes. `close()`
 * goes Back when this session pushed the entry — restoring the exact
 * pre-open URL — and replaces when the panel arrived by deep link, where
 * Back would leave the page entirely.
 */
export function useSlideoverParam(param: string) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const selectedId = searchParams.get(param);
  const pushedRef = useRef(false);

  // Back/Forward (or any navigation we did not initiate) settles whether
  // the open entry is still ours to pop.
  useEffect(() => {
    if (!selectedId) pushedRef.current = false;
  }, [selectedId]);

  const urlFor = useCallback(
    (id: string | null) =>
      slideoverUrl(pathname, searchParams.toString(), param, id),
    [pathname, searchParams, param],
  );

  const open = useCallback(
    (id: string) => {
      pushedRef.current = true;
      router.push(urlFor(id), { scroll: false });
    },
    [router, urlFor],
  );

  const step = useCallback(
    (id: string) => {
      router.replace(urlFor(id), { scroll: false });
    },
    [router, urlFor],
  );

  const close = useCallback(() => {
    if (pushedRef.current) {
      pushedRef.current = false;
      router.back();
    } else {
      router.replace(urlFor(null), { scroll: false });
    }
  }, [router, urlFor]);

  return { selectedId, open, step, close };
}

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function DetailSlideover({
  label,
  eyebrow,
  title,
  subtitle,
  status,
  headerActions,
  position,
  onPrev,
  onNext,
  prevLabel = "Previous record",
  nextLabel = "Next record",
  onClose,
  wide = false,
  footer,
  children,
}: {
  /** Accessible name for the dialog, e.g. "Student detail". */
  label: string;
  eyebrow?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  status?: ReactNode;
  /** Extra header controls (e.g. copy link), before Prev/Next/Close. */
  headerActions?: ReactNode;
  /** "3 of 42" within the filtered list; omit outside it. */
  position?: string | null;
  onPrev?: (() => void) | null;
  onNext?: (() => void) | null;
  prevLabel?: string;
  nextLabel?: string;
  onClose: () => void;
  /** Wider panel for form-heavy records (admissions decisions, HR). */
  wide?: boolean;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const panelRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  // Focus in on open, back to the opening row on close; lock body scroll
  // while the panel is up so the list behind does not move.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previousOverflow;
      if (opener && document.contains(opener)) opener.focus();
    };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      const target = event.target as HTMLElement | null;
      const inField =
        target && ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
      if (!inField && event.key === "ArrowLeft" && onPrev) onPrev();
      if (!inField && event.key === "ArrowRight" && onNext) onNext();
      if (event.key === "Tab" && panelRef.current) {
        const focusable = Array.from(
          panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE),
        ).filter((el) => el.offsetParent !== null || el === document.activeElement);
        if (focusable.length === 0) return;
        const first = focusable[0]!;
        const last = focusable[focusable.length - 1]!;
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, onPrev, onNext]);

  return (
    <div
      className="fixed inset-0 z-50"
      role="dialog"
      aria-modal="true"
      aria-label={label}
    >
      <button
        type="button"
        aria-label={`Close ${label.toLowerCase()}`}
        className="absolute inset-0 bg-black/40"
        onClick={onClose}
      />
      <aside
        ref={panelRef}
        className={cn(
          "absolute inset-y-0 right-0 flex w-full min-w-0 flex-col bg-background shadow-2xl animate-in slide-in-from-right duration-200",
          wide ? "sm:max-w-xl" : "sm:max-w-md",
        )}
      >
        <header className="flex items-start justify-between gap-2 border-b p-4 pt-[max(1rem,env(safe-area-inset-top))] sm:p-5">
          <div className="min-w-0 flex-1">
            {eyebrow ? (
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                {eyebrow}
              </p>
            ) : null}
            <h2 className="mt-1 break-words text-xl font-semibold">{title}</h2>
            {subtitle ? (
              <p className="mt-1 break-words text-sm text-muted-foreground">
                {subtitle}
              </p>
            ) : null}
            {status ? <div className="mt-2">{status}</div> : null}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {headerActions}
            {position ? (
              <span
                className="px-1 text-xs tabular-nums text-muted-foreground"
                aria-label={`Record ${position} in the list`}
              >
                {position}
              </span>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={prevLabel}
              disabled={!onPrev}
              onClick={() => onPrev?.()}
            >
              <ChevronLeft className="h-4 w-4" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={nextLabel}
              disabled={!onNext}
              onClick={() => onNext?.()}
            >
              <ChevronRight className="h-4 w-4" />
            </Button>
            <Button
              ref={closeRef}
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Close"
              onClick={onClose}
            >
              <X className="h-4 w-4" />
            </Button>
          </div>
        </header>
        <div className="min-w-0 flex-1 overflow-y-auto overflow-x-hidden p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:p-5">
          {children}
        </div>
        {footer ? (
          <footer className="border-t p-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
            {footer}
          </footer>
        ) : null}
      </aside>
    </div>
  );
}
