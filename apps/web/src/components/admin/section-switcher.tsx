"use client";

import { SCHOOL_SECTIONS } from "@school-kit/types";

import { useSection } from "@/lib/section/section";
import { cn } from "@/lib/utils";

// All / Nursery & Primary / Secondary — for schools running two sections
// under one administrator. Sits under the school name in the sidebar and
// mobile drawer; Students and Classes narrow to the chosen section.
export function SectionSwitcher() {
  const [section, setSection] = useSection();
  return (
    <div className="border-b border-border/80 px-3 py-3">
      <p className="px-2 pb-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
        Section
      </p>
      <div role="group" aria-label="School section" className="grid grid-cols-3 gap-1 rounded-lg bg-muted/60 p-1">
        {SCHOOL_SECTIONS.map((s) => (
          <button
            key={s.value}
            type="button"
            aria-pressed={section === s.value}
            onClick={() => setSection(s.value)}
            className={cn(
              "min-h-9 rounded-md px-1 text-xs font-semibold transition-colors",
              section === s.value
                ? "bg-primary text-primary-foreground shadow-sm"
                : "text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            {s.shortLabel}
          </button>
        ))}
      </div>
      {section !== "all" && (
        <p className="px-2 pt-2 text-xs text-muted-foreground">
          Showing {section === "secondary" ? "Secondary" : "Nursery & Primary"} students and classes.
        </p>
      )}
    </div>
  );
}
