// Pure helpers for the public admission form (apps/portal apply page):
// client validation that mirrors the API schema, draft (autosave)
// serialisation, class-dropdown search and duplicate-document detection.
// Kept dependency-free so the rules are unit-testable without a browser.

export type ApplyFieldMode = "REQUIRED" | "OPTIONAL" | "OFF";

export interface ApplyFormShape {
  fields: Record<string, ApplyFieldMode>;
  questions: { id: string; label: string; kind: string; options: string[]; required: boolean }[];
}

export interface ApplyDocumentShape {
  slot: string;
  label: string;
  mode: ApplyFieldMode;
  file?: { name: string; size: number; type: string; lastModified: number } | undefined;
}

export const APPLY_MAX_BYTES = 10 * 1024 * 1024;
const PHONE = /^\+?[0-9 ]{7,20}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DOCUMENT_TYPES = ["image/jpeg", "image/png", "image/webp", "application/pdf"];

/** Field-id -> plain-language message. Ids match the page's input ids. */
export type ApplyErrors = Record<string, string>;

const OPTIONAL_FIELD_IDS: Record<string, string> = {
  middleName: "childMiddleName",
  previousSchool: "previousSchool",
  previousClass: "previousClass",
  homeAddress: "homeAddress",
  religion: "religion",
  stateOfOrigin: "stateOfOrigin",
  medicalNeeds: "medicalNeeds",
};
const OPTIONAL_FIELD_LABELS: Record<string, string> = {
  middleName: "Child's middle name",
  previousSchool: "Previous school",
  previousClass: "Previous class",
  homeAddress: "Home address",
  religion: "Religion",
  stateOfOrigin: "State of origin",
  medicalNeeds: "Medical needs or allergies",
};

export function validateApplyForm(input: {
  values: Record<string, string>;
  second: Record<string, string>;
  answers: Record<string, string>;
  form: ApplyFormShape;
  documents: ApplyDocumentShape[];
  consent: boolean;
  today?: string;
}): ApplyErrors {
  const errors: ApplyErrors = {};
  const v = (k: string) => (input.values[k] ?? "").trim();
  const today = input.today ?? new Date().toISOString().slice(0, 10);

  if (!v("classLevelId")) errors.classLevelId = "Choose the class applying for.";
  if (!v("childFirstName")) errors.childFirstName = "Enter the child's first name.";
  if (!v("childLastName")) errors.childLastName = "Enter the child's surname.";
  if (!v("dateOfBirth")) errors.dateOfBirth = "Enter the date of birth.";
  else if (!/^\d{4}-\d{2}-\d{2}$/.test(v("dateOfBirth")) || v("dateOfBirth") > today)
    errors.dateOfBirth = "Enter a date of birth that is not in the future.";
  if (!v("gender")) errors.gender = "Choose the child's gender.";

  for (const [field, id] of Object.entries(OPTIONAL_FIELD_IDS)) {
    if (input.form.fields[field] === "REQUIRED" && !v(id))
      errors[id] = `${OPTIONAL_FIELD_LABELS[field]} is required by this school.`;
  }

  if (!v("guardianFirstName")) errors.guardianFirstName = "Enter your first name.";
  if (!v("guardianLastName")) errors.guardianLastName = "Enter your surname.";
  if (!PHONE.test(v("guardianPhone"))) errors.guardianPhone = "Enter a phone number the school can reach.";
  if (!EMAIL.test(v("guardianEmail"))) errors.guardianEmail = "Enter your email address. The school replies by email.";

  // A second guardian who is started must be finished; a required one must
  // be started. Half-filled details only slow the school down.
  const secondMode = input.form.fields.secondGuardian;
  const s = (k: string) => (input.second[k] ?? "").trim();
  const secondStarted = Boolean(s("firstName") || s("lastName") || s("phone") || s("email"));
  if (secondMode !== "OFF" && (secondMode === "REQUIRED" || secondStarted)) {
    if (!s("firstName")) errors.secondFirstName = "Enter the second guardian's first name, or clear this section.";
    if (!s("lastName")) errors.secondLastName = "Enter the second guardian's surname, or clear this section.";
    if (!PHONE.test(s("phone"))) errors.secondPhone = "Enter the second guardian's phone number, or clear this section.";
    if (s("email") && !EMAIL.test(s("email"))) errors.secondEmail = "Enter a valid email address, or leave it empty.";
  }

  for (const q of input.form.questions) {
    const answer = (input.answers[q.id] ?? "").trim();
    if (q.required && !answer) errors[`question-${q.id}`] = `Answer "${q.label}".`;
    else if (answer && q.kind === "CHOICE" && !q.options.includes(answer))
      errors[`question-${q.id}`] = `Choose one of the answers to "${q.label}".`;
  }

  const seenFiles = new Map<string, string>();
  for (const d of input.documents) {
    const id = `document-${d.slot}`;
    if (d.mode === "REQUIRED" && !d.file) {
      errors[id] = `Attach the ${d.label.toLowerCase()}.`;
      continue;
    }
    if (!d.file) continue;
    if (d.file.size > APPLY_MAX_BYTES) errors[id] = `The ${d.label.toLowerCase()} is over 10 MB. Send a smaller photo or PDF.`;
    else if (d.file.type && !DOCUMENT_TYPES.includes(d.file.type))
      errors[id] = `The ${d.label.toLowerCase()} must be a JPG, PNG or WebP photo, or a PDF.`;
    // The same file in two slots is almost always a picking mistake.
    const key = `${d.file.name}:${d.file.size}:${d.file.lastModified}`;
    const first = seenFiles.get(key);
    if (first && !errors[id]) errors[id] = `This is the same file as ${first}. Choose the ${d.label.toLowerCase()} instead.`;
    else seenFiles.set(key, d.label.toLowerCase());
  }

  if (!input.consent) errors.consent = "Tick the consent box to send the application.";
  return errors;
}

// ─── Draft autosave ──────────────────────────────────────────────────────────
// Answers only: never documents, consent or the honeypot. The page stores
// this in sessionStorage (this tab only), so a refresh or accidental
// navigation does not lose a long form, and nothing lingers on a shared
// device after the tab closes.

export interface ApplyDraft {
  values: Record<string, string>;
  second: Record<string, string>;
  answers: Record<string, string>;
}

const cleanRecord = (raw: unknown): Record<string, string> => {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, string> = {};
  for (const [k, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string" && value.length <= 1000) out[k] = value;
  }
  return out;
};

export function parseApplyDraft(raw: string | null): ApplyDraft | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { version?: unknown; values?: unknown; second?: unknown; answers?: unknown };
    if (parsed.version !== 1) return null;
    const draft = { values: cleanRecord(parsed.values), second: cleanRecord(parsed.second), answers: cleanRecord(parsed.answers) };
    const meaningful = [...Object.values(draft.values), ...Object.values(draft.second), ...Object.values(draft.answers)].some(
      (value) => value.trim() !== "" && value !== "MOTHER" && value !== "FATHER",
    );
    return meaningful ? draft : null;
  } catch {
    return null;
  }
}

export function serializeApplyDraft(draft: ApplyDraft): string {
  return JSON.stringify({ version: 1, ...draft });
}

// ─── Class dropdown search ───────────────────────────────────────────────────

/** Filter class levels by a typed search, always keeping the chosen one. */
export function filterClassLevels<T extends { id: string; name: string }>(levels: T[], query: string, selectedId: string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return levels;
  return levels.filter((l) => l.id === selectedId || l.name.toLowerCase().includes(q));
}
