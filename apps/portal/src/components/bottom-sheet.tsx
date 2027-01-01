"use client";

// Waves 11-12 bottom-sheet primitive for the portal (parents + students).
//
// The portal is a separate Next app from staff web and has no shared
// DetailSlideover to import, so the same shell contract is rebuilt here,
// mobile-first: a sheet rising from the bottom of a phone (grab handle,
// rounded top, 92dvh cap, safe-area padding, min-w-0/break-words so
// 360/390px never scrolls sideways), centred as a capped sheet on larger
// screens. The record id lives in the query string (useBottomSheetParam):
// opening pushes so browser Back closes the sheet, Prev/Next replace so
// one Back still closes, refresh/share reopen it. Focus moves in, Tab is
// trapped, Esc/overlay close, focus returns to the row that opened it,
// and the page behind keeps its scroll place (scroll: false).
//
// Permissions are NOT decided here: each sheet renders only data its
// page already loaded through the existing guardian/student-gated read.

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  useCallback,
  useEffect,
  useRef,
  type ReactNode,
} from "react";

import { bottomSheetUrl } from "@/lib/bottom-sheet";

export function useBottomSheetParam(param: string) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const selectedId = searchParams.get(param);
  const pushedRef = useRef(false);

  useEffect(() => {
    if (!selectedId) pushedRef.current = false;
  }, [selectedId]);

  const urlFor = useCallback(
    (id: string | null) =>
      bottomSheetUrl(pathname, searchParams.toString(), param, id),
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
      // Deep link: Back would leave the page, so replace the param away.
      router.replace(urlFor(null), { scroll: false });
    }
  }, [router, urlFor]);

  return { selectedId, open, step, close };
}

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function Chevron({ direction }: { direction: "left" | "right" }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className="h-5 w-5"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={direction === "left" ? "m15 18-6-6 6-6" : "m9 18 6-6-6-6"} />
    </svg>
  );
}

export function BottomSheet({
  label,
  eyebrow,
  title,
  subtitle,
  status,
  position,
  onPrev,
  onNext,
  prevLabel = "Previous item",
  nextLabel = "Next item",
  onClose,
  footer,
  children,
}: {
  label: string;
  eyebrow?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  status?: ReactNode;
  position?: string | null;
  onPrev?: (() => void) | null;
  onNext?: (() => void) | null;
  prevLabel?: string;
  nextLabel?: string;
  onClose: () => void;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const panelRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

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
        ).filter(
          (el) => el.offsetParent !== null || el === document.activeElement,
        );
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

  const iconButton =
    "flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full text-muted-foreground transition hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-35 disabled:hover:bg-transparent";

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
        className="absolute inset-0 bg-black/45"
        onClick={onClose}
      />
      <section
        ref={panelRef}
        className="absolute inset-x-0 bottom-0 mx-auto flex max-h-[92dvh] w-full min-w-0 flex-col rounded-t-[1.75rem] bg-background shadow-2xl animate-in slide-in-from-bottom duration-200 sm:inset-x-4 sm:bottom-4 sm:max-w-lg sm:rounded-[1.75rem]"
      >
        <div aria-hidden className="flex shrink-0 justify-center pt-2.5">
          <span className="h-1.5 w-11 rounded-full bg-muted-foreground/30" />
        </div>
        <header className="flex items-start justify-between gap-2 px-5 pb-3 pt-2">
          <div className="min-w-0 flex-1">
            {eyebrow ? (
              <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {eyebrow}
              </p>
            ) : null}
            <h2 className="mt-1 break-words text-xl font-bold tracking-tight">
              {title}
            </h2>
            {subtitle ? (
              <p className="mt-1 break-words text-sm text-muted-foreground">
                {subtitle}
              </p>
            ) : null}
            {status ? <div className="mt-2 flex flex-wrap gap-1.5">{status}</div> : null}
          </div>
          <div className="flex shrink-0 items-center">
            {position ? (
              <span
                className="px-1 text-xs tabular-nums text-muted-foreground"
                aria-label={`Item ${position} in the list`}
              >
                {position}
              </span>
            ) : null}
            {(onPrev !== undefined || onNext !== undefined) && (
              <>
                <button
                  type="button"
                  className={iconButton}
                  aria-label={prevLabel}
                  disabled={!onPrev}
                  onClick={() => onPrev?.()}
                >
                  <Chevron direction="left" />
                </button>
                <button
                  type="button"
                  className={iconButton}
                  aria-label={nextLabel}
                  disabled={!onNext}
                  onClick={() => onNext?.()}
                >
                  <Chevron direction="right" />
                </button>
              </>
            )}
            <button
              ref={closeRef}
              type="button"
              className={iconButton}
              aria-label="Close"
              onClick={onClose}
            >
              <svg
                aria-hidden
                viewBox="0 0 24 24"
                className="h-5 w-5"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
              >
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </button>
          </div>
        </header>
        <div className="min-w-0 flex-1 overflow-y-auto overflow-x-hidden px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
          {children}
        </div>
        {footer ? (
          <footer className="shrink-0 border-t px-5 py-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
            {footer}
          </footer>
        ) : null}
      </section>
    </div>
  );
}
