import { basePrisma } from "@school-kit/db";

// Resolving a school code, current or old (docs/modules/school-addresses.md).
//
// A school may change its address (schools.slug); its earlier codes live in
// school_previous_addresses and keep working forever. Every public surface that
// takes a code — student sign-in, the result checker, the admission form, exam
// packs, ID card checks — resolves it here, so a printed PIN card or a code on
// a student's phone still finds the school after a change.
//
// Neither read needs a tenant: `schools` has no RLS, and
// school_previous_addresses has a read-all policy (codes are public).

const CODE_RE = /^[a-z0-9-]{1,80}$/;

export function normaliseCode(raw: string): string {
  return raw.trim().toLowerCase();
}

export interface ResolvedSchoolCode {
  schoolId: string;
  /** The school's CURRENT code. */
  slug: string;
  /** True when the code given was one of the school's earlier codes. */
  previous: boolean;
}

export async function resolveSchoolCode(raw: string): Promise<ResolvedSchoolCode | null> {
  const code = normaliseCode(raw);
  if (!CODE_RE.test(code)) return null;
  const school = await basePrisma.school.findUnique({ where: { slug: code }, select: { id: true, slug: true } });
  if (school) return { schoolId: school.id, slug: school.slug, previous: false };
  const old = await basePrisma.schoolPreviousAddress.findUnique({
    where: { slug: code },
    select: { school: { select: { id: true, slug: true } } },
  });
  return old ? { schoolId: old.school.id, slug: old.school.slug, previous: true } : null;
}

/**
 * The school's current code for whatever was typed, or the typed code itself
 * (normalised) when no school has it. For surfaces that must behave the same
 * for a known and an unknown school (student sign-in, the result checker), so
 * their lockout counters and lookups key on one code per school.
 */
export async function currentSchoolCode(raw: string): Promise<string> {
  return (await resolveSchoolCode(raw))?.slug ?? normaliseCode(raw);
}

/** Whether a code is in use by any school, now or before. */
export async function schoolCodeTaken(code: string): Promise<boolean> {
  const [current, old] = await Promise.all([
    basePrisma.school.findUnique({ where: { slug: code }, select: { id: true } }),
    basePrisma.schoolPreviousAddress.findUnique({ where: { slug: code }, select: { id: true } }),
  ]);
  return current !== null || old !== null;
}

/**
 * Sign-in at a school's own address (docs/modules/school-hosted-apps.md): the
 * staff and parent sign-in pages there send the school's code, and only an
 * account at that school may sign in. No code (portal.schoolkit.ng,
 * app.schoolkit.ng, the apps) allows any school; a code no school has allows
 * none, so it fails exactly like a wrong password.
 */
export async function signInSchoolScope(rawCode: string | undefined): Promise<(schoolId: string) => boolean> {
  if (rawCode === undefined) return () => true;
  const found = await resolveSchoolCode(rawCode);
  return (schoolId) => found !== null && found.schoolId === schoolId;
}

/**
 * Slug shapes the team itself has used for throwaway schools (Sprint 1 SEO
 * audit, 2026-11-28: `test-school`, `test-school-nigeria`,
 * `schoolkit-test-school` and `db-check-1785792821` were all live in the
 * sitemap index). This is an INVENTORY SUGGESTION ONLY — a prompt for an
 * operator to look at a school and verify it with the owner. It must never
 * classify a school by itself (maintainer amendment, 2026-12-13): a real
 * school can legitimately hold a slug like `test-academy`, and classifying
 * from the slug alone would also make its search eligibility impossible to
 * restore without a rename. Classification is the operator-set
 * `isInternalTestSchool` flag and nothing else. See docs/technical-seo.md.
 */
const INTERNAL_TEST_SLUG_PREFIXES = ["test-", "demo-", "schoolkit-test-", "db-check-"];

export function slugSuggestsInternalTestSchool(slug: string): boolean {
  const s = slug.toLowerCase();
  return s === "test" || s === "demo" || INTERNAL_TEST_SLUG_PREFIXES.some((p) => s.startsWith(p));
}

/**
 * The one search-eligibility decision for a school (docs/technical-seo.md,
 * "School indexing policy"). Every public surface reads the school's state
 * through here instead of inventing its own gate — before 2026-11-28 the
 * front page, the website pages, admissions and the result checker each
 * checked a different subset, and the result checker checked nothing.
 *
 *   INDEXABLE          a real, ACTIVE school: its pages are served for
 *                      search — sitemap index, per-school sitemap, index
 *                      metadata.
 *   NOINDEX_FUNCTIONAL the school works exactly as before — sign-in,
 *                      parents, admissions, result checking, previews —
 *                      but nothing it serves is for search: schools an
 *                      operator has explicitly flagged internal-test
 *                      (after owner verification), schools still
 *                      ONBOARDING, ARCHIVED schools. Pages are served
 *                      with noindex metadata, the school is out of the
 *                      sitemap index and serves no per-school sitemap.
 *                      Noindex, not a block: crawlers must be able to
 *                      fetch the pages to see the noindex.
 *   RESTRICTED         suspended, or deletion started: no public surface
 *                      at all. Each surface answers with its usual
 *                      not-found, exactly as for a school that never was.
 *
 * The ONLY internal-test signal read here is the durable operator-set
 * `isInternalTestSchool` column (migration 20270302120000). Neither the
 * slug (slugSuggestsInternalTestSchool above) nor
 * `aiDataClassification = 'FICTIONAL'` classifies a school: both are
 * inventory hints for owner verification, never inputs to this decision
 * (maintainer amendment, 2026-12-13). That is also what makes restore
 * work: clearing the flag through the audited platform-admin endpoint
 * returns a legitimate school to INDEXABLE under its existing slug, with
 * no rename. The cost is deliberate — an unflagged throwaway school stays
 * indexable until an operator verifies and flags it.
 */
export type SchoolSearchEligibility = "INDEXABLE" | "NOINDEX_FUNCTIONAL" | "RESTRICTED";

export interface SchoolSearchEligibilityInput {
  slug: string;
  /** SchoolStatus; the SUSPENDED value is unused (suspension is the timestamp) but handled. */
  status: string;
  suspendedAt: Date | null;
  deletionStartedAt: Date | null;
  isInternalTestSchool: boolean;
}

export function schoolSearchEligibility(s: SchoolSearchEligibilityInput): SchoolSearchEligibility {
  if (s.suspendedAt || s.deletionStartedAt || s.status === "SUSPENDED") return "RESTRICTED";
  if (s.status !== "ACTIVE") return "NOINDEX_FUNCTIONAL";
  if (s.isInternalTestSchool) return "NOINDEX_FUNCTIONAL";
  return "INDEXABLE";
}

/**
 * Every school whose public page is up and meant for search — the
 * INDEXABLE schools, per schoolSearchEligibility above. For the
 * search-engine sitemap index (docs/modules/school-website.md, "Search";
 * docs/technical-seo.md). The live-school part of the filter matches the
 * one the messaging paths use (`status: "ACTIVE", suspendedAt: null,
 * deletionStartedAt: null`); before 2026-11-28 a school whose deletion had
 * started stayed in the index until its row was gone. A school leaves the
 * index only when an operator has flagged it internal-test (or it stops
 * being ACTIVE/live) — never because of its slug or its AI data
 * classification.
 * `schools` has no RLS; this reads codes, dates and flags only, never contacts.
 */
export async function listPublicSchoolCodes(): Promise<{ slug: string; updatedAt: Date }[]> {
  const schools = await basePrisma.school.findMany({
    where: { status: "ACTIVE", suspendedAt: null, deletionStartedAt: null, isInternalTestSchool: false },
    select: { slug: true, updatedAt: true, status: true, suspendedAt: true, deletionStartedAt: true, isInternalTestSchool: true },
    orderBy: { slug: "asc" },
    take: 50_000,
  });
  return schools
    .filter((s) => schoolSearchEligibility(s) === "INDEXABLE")
    .map((s) => ({ slug: s.slug, updatedAt: s.updatedAt }));
}
