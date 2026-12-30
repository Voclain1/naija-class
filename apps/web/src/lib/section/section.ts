"use client";

import { useCallback, useEffect, useState } from "react";

import type { SchoolSection } from "@school-kit/types";

import { useAuth } from "@/lib/auth/use-auth";

// The section an admin is currently looking at (All / Nursery & Primary /
// Secondary). A view preference, not a permission: it only narrows lists
// that opt in (Students, Classes). Stored per school so switching schools
// never carries another school's section over.
const EVENT = "schoolkit:section-change";
const keyFor = (schoolId: string) => `sk-section:${schoolId}`;

export function parseSection(raw: string | null): SchoolSection {
  return raw === "nursery-primary" || raw === "secondary" ? raw : "all";
}

export function useSection(): [SchoolSection, (next: SchoolSection) => void] {
  const { school } = useAuth();
  const schoolId = school?.id ?? "";
  const [section, setSectionState] = useState<SchoolSection>("all");

  useEffect(() => {
    if (!schoolId) return;
    try {
      setSectionState(parseSection(window.localStorage.getItem(keyFor(schoolId))));
    } catch {
      setSectionState("all");
    }
    const onChange = (e: Event) => {
      const detail = (e as CustomEvent<{ schoolId: string; section: SchoolSection }>).detail;
      if (detail.schoolId === schoolId) setSectionState(detail.section);
    };
    window.addEventListener(EVENT, onChange);
    return () => window.removeEventListener(EVENT, onChange);
  }, [schoolId]);

  const setSection = useCallback(
    (next: SchoolSection) => {
      setSectionState(next);
      if (!schoolId) return;
      try {
        window.localStorage.setItem(keyFor(schoolId), next);
      } catch {
        // Blocked storage: the switch still works for this visit.
      }
      window.dispatchEvent(new CustomEvent(EVENT, { detail: { schoolId, section: next } }));
    },
    [schoolId],
  );

  return [section, setSection];
}
