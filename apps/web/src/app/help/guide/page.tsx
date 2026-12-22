import type { Metadata } from "next";
import type { ComponentPropsWithoutRef } from "react";
import ReactMarkdown from "react-markdown";
import rehypeSlug from "rehype-slug";

import guideMarkdown from "../../../../../../docs/onboarding-guide.md";

// The single source of truth is docs/onboarding-guide.md — this page renders
// it as-is rather than maintaining a second copy in apps/web. See
// next.config.mjs's webpack() for how the import above resolves (inlined at
// build time via `asset/source`, not a runtime file read).
//
// rehypeSlug generates heading ids that match the guide's own internal
// anchor links (e.g. "[Fee catalog](#9-fee-catalog)") — without it those
// links would have nothing to scroll to, since react-markdown doesn't
// generate heading ids on its own.
//
// The guide's only external link (the demo video) has to open in a new tab —
// react-markdown renders a plain <a> otherwise, and following it in-place
// would drop the reader out of the app mid-guide. Internal anchor links
// (#9-fee-catalog and friends) are left exactly as they were.
// Public to read, not to index (decision 2026-12-21, docs/technical-seo.md
// "Staff app host"): the guide is deliberately reachable without sign-in so
// it can be sent to a school before it registers, but the staff app is not
// a search surface (#572) and the guide is not marketing copy. Restated
// here rather than left to the root layout alone, so the decision survives
// a layout change; robots.ts allows this one path so crawlers can fetch
// the page and honour the noindex instead of indexing a blocked bare URL.
export const metadata: Metadata = {
  title: "Getting started guide — SchoolKit",
  robots: { index: false, follow: false },
};

const markdownComponents = {
  a({ href, children, ...props }: ComponentPropsWithoutRef<"a">) {
    const isExternal = href?.startsWith("http");
    return (
      <a
        href={href}
        {...props}
        {...(isExternal ? { target: "_blank", rel: "noopener noreferrer" } : {})}
      >
        {children}
      </a>
    );
  },
};

// Server component, no data fetching: this is genuinely just "render this
// static file," so there's nothing here that needs "use client".
//
// Body text is deliberately large (prose-base, prose-lg from md up): the
// guide's reader is a school owner who may not be comfortable on a computer,
// and was prose-sm until 2026-10-06. The guide itself uses no blockquotes —
// typography's blockquote is a thick left border, which the no-accent-borders
// rule forbids — and no tables, which react-markdown cannot render without
// remark-gfm.
export default function HelpGuidePage() {
  return (
    <div className="mx-auto w-full max-w-3xl">
      <article
        className="
          prose prose-base max-w-none md:prose-lg dark:prose-invert
          prose-headings:font-serif prose-headings:font-medium
          prose-a:text-primary prose-li:my-1
        "
      >
        <ReactMarkdown rehypePlugins={[rehypeSlug]} components={markdownComponents}>
          {guideMarkdown}
        </ReactMarkdown>
      </article>
    </div>
  );
}
