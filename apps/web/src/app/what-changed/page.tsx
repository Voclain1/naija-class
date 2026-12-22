import type { Metadata } from "next";

import { WHAT_CHANGED_METADATA, WHAT_CHANGED_RELEASES } from "@/lib/what-changed";

// /what-changed — new features and important fixes, in plain words, for
// signed-in staff (docs/modules/what-changed.md). The layout beside this
// file is the sign-in gate; middleware.ts adds the edge gate and the
// X-Robots-Tag: noindex header. The metadata below repeats the root
// layout's noindex on this page itself, so the page stays out of search
// engines even if the root policy ever changes.
export const metadata: Metadata = WHAT_CHANGED_METADATA;

export default function WhatChangedPage() {
  return (
    <div className="mx-auto w-full max-w-3xl">
      <h1 className="text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
        What&apos;s new
      </h1>
      <p className="mt-2 text-sm leading-6 text-muted-foreground sm:text-base">
        New features and important fixes in SchoolKit, in plain words. Only
        changes your school would notice are listed here.
      </p>

      {WHAT_CHANGED_RELEASES.map((release) => (
        <section key={release.date} className="mt-8" aria-label={release.dateLabel}>
          <h2 className="text-lg font-semibold text-foreground">{release.dateLabel}</h2>
          {release.sections.map((section) => (
            <div
              key={section.heading}
              className="mt-4 rounded-xl border border-border bg-card p-4 sm:p-6"
            >
              <h3 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground">
                {section.heading}
              </h3>
              <ul className="mt-3 space-y-3">
                {section.items.map((item) => (
                  <li
                    key={item.title ?? item.body}
                    className="text-sm leading-6 text-foreground sm:text-base"
                  >
                    {item.title ? (
                      <>
                        <strong className="font-semibold">{item.title}</strong>
                        {" — "}
                        {item.body}
                      </>
                    ) : (
                      item.body
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </section>
      ))}
    </div>
  );
}
