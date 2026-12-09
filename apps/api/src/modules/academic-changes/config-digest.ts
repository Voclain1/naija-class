import { hashOf } from "./grading-change.rules";
import type { TenantDb } from "../grading/grading-resolution";

// Content digests of the records an academic change or a restore depends on.
//
// The first version of these fingerprints was a row count plus the newest
// updated_at. That misses real changes: a score removed and another added in the
// same moment keeps the count; a row changed without its timestamp moving (raw SQL,
// a restore that copies old timestamps) keeps the maximum; and it said nothing at
// all about report cards, summaries, exam papers or term bindings. These digests
// hash every row's identity AND the fields that matter, in a fixed order, inside
// the database, so a change to any one row changes the digest.

export interface TableDigest {
  rows: number;
  hash: string;
}

export interface TermDigest {
  scores: TableDigest;
  summaries: TableDigest;
  reportCards: TableDigest;
  examPapers: TableDigest;
  termBindings: TableDigest;
}

type Row = { n: number; h: string | null };
const toDigest = (r: Row | undefined): TableDigest => ({ rows: r?.n ?? 0, hash: r?.h ?? "" });

export async function termDigest(db: TenantDb, termIds: readonly string[]): Promise<TermDigest> {
  const ids = [...termIds].sort();
  if (ids.length === 0) {
    const empty = { rows: 0, hash: "" };
    return { scores: empty, summaries: empty, reportCards: empty, examPapers: empty, termBindings: empty };
  }
  const [scores, summaries, cards, papers, terms] = await Promise.all([
    db.$queryRaw<Row[]>`SELECT count(*)::int AS n, md5(string_agg(id || ':' || component_id || ':' || score::text || ':' || coalesce(raw_score::text, '') || ':' || coalesce(raw_out_of::text, '') || ':' || extract(epoch FROM updated_at)::text, ',' ORDER BY id)) AS h FROM assessment_scores WHERE term_id = ANY(${ids})`,
    db.$queryRaw<Row[]>`SELECT count(*)::int AS n, md5(string_agg(id || ':' || total_score::text || ':' || coalesce(letter_grade, '') || ':' || coalesce(subject_position::text, '') || ':' || coalesce(class_position::text, '') || ':' || coalesce(subject_signed_off_at::text, '') || ':' || extract(epoch FROM updated_at)::text, ',' ORDER BY id)) AS h FROM assessments WHERE term_id = ANY(${ids})`,
    db.$queryRaw<Row[]>`SELECT count(*)::int AS n, md5(string_agg(id || ':' || status::text || ':' || coalesce(overall_total::text, '') || ':' || extract(epoch FROM updated_at)::text, ',' ORDER BY id)) AS h FROM report_cards WHERE term_id = ANY(${ids})`,
    db.$queryRaw<Row[]>`SELECT count(*)::int AS n, md5(string_agg(id || ':' || coalesce(component_id, '') || ':' || status::text || ':' || extract(epoch FROM updated_at)::text, ',' ORDER BY id)) AS h FROM exam_papers WHERE term_id = ANY(${ids})`,
    db.$queryRaw<Row[]>`SELECT count(*)::int AS n, md5(string_agg(id || ':' || coalesce(grading_revision_id, '-'), ',' ORDER BY id)) AS h FROM terms WHERE id = ANY(${ids})`,
  ]);
  return {
    scores: toDigest(scores[0]),
    summaries: toDigest(summaries[0]),
    reportCards: toDigest(cards[0]),
    examPapers: toDigest(papers[0]),
    termBindings: toDigest(terms[0]),
  };
}

export const digestKey = (d: TermDigest): string => hashOf(d);

// Terms whose scores belong to a column of a revision the term does not resolve to.
// This must be empty after every change and every restore.
export async function findIncompatibleTerms(db: TenantDb): Promise<string[]> {
  const rows = await db.$queryRaw<{ term_id: string }[]>`
    SELECT DISTINCT s.term_id
    FROM assessment_scores s
    JOIN grading_components c ON c.id = s.component_id
    JOIN terms t ON t.id = s.term_id
    CROSS JOIN grading_schemes g
    WHERE c.revision_id <> COALESCE(t.grading_revision_id, g.current_revision_id)`;
  return rows.map((r) => r.term_id);
}

// Exam papers linked to a column the paper's term does not use.
export async function findIncompatiblePapers(db: TenantDb): Promise<string[]> {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT p.id
    FROM exam_papers p
    JOIN grading_components c ON c.id = p.component_id
    JOIN terms t ON t.id = p.term_id
    CROSS JOIN grading_schemes g
    WHERE c.revision_id <> COALESCE(t.grading_revision_id, g.current_revision_id)`;
  return rows.map((r) => r.id);
}

// Draft report cards are rebuilt from live scores, so their stamp follows the
// term's configuration after a change that rewrote the term's scores (or after
// that change is restored). Only DRAFT cards: a card past DRAFT is issued work
// and keeps the configuration it was issued under, and a change that would
// alter one is blocked until an administrator reopens it.
export async function restampDraftCards(db: TenantDb, termIds: string[]): Promise<number> {
  if (termIds.length === 0) return 0;
  return db.$executeRaw`
    UPDATE report_cards c
       SET grading_revision_id = COALESCE(t.grading_revision_id, g.current_revision_id),
           boundary_set_id = COALESCE(t.boundary_set_id, g.current_boundary_set_id),
           config_stamp_basis = 'BUILT'
      FROM terms t, grading_schemes g
     WHERE c.term_id = t.id AND g.school_id = c.school_id
       AND c.status = 'DRAFT' AND c.term_id = ANY(${termIds}::text[])`;
}
