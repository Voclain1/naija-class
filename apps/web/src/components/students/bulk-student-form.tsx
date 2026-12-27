"use client";

import { AlertCircle, Check, Loader2, Plus, Trash2 } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { useFieldArray, useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import { MAX_BULK_STUDENTS, type AdmissionNumberSettingsDto, type BulkCreateStudentsInput, type CreateStudentInput, type PossibleDuplicateStudent } from "@school-kit/types";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useAuth } from "@/lib/auth/use-auth";
import { intakeOutcomeUnknown, validIntakeDate, type IntakeReview } from "@/lib/students/intake-review";
import { ServerIntakeDialog } from "./server-intake-dialog";
import { IntakeSession } from "@/lib/students/intake-session";
import { intakeApi } from "@/lib/students/intake-api";
import { IntakeReviewDialog } from "./intake-review-dialog";
import { ApiError } from "@/lib/api-client";
import {
  conflictRows,
  duplicateRows,
  isTerminalAuthFailure,
  partialSaveNotice,
  repeatedAdmissionRows,
  toBatches,
} from "@/lib/students/bulk-create";
import { bulkCreateStudents } from "@/lib/students/students-api";

import { admissionNumberHint } from "./admission-numbers";
import { PlacementPicker, type PlacementValue, type PlacementSummary } from "./placement-picker";

// /students/new/bulk — spreadsheet-like inline entry for adding several
// students at once. Deliberately NOT a shared abstraction with
// student-form.tsx: same field-validation rules are duplicated here rather
// than extracted, per the same "don't refactor the proven single-add path
// under time pressure" call made in this feature's plan-first. If the two
// forms drift, that's an acceptable cost for not destabilizing the
// highest-traffic student-creation flow same-day.
//
// FIELD SET (narrowed 2026-08-18): admission number, first/middle/last name,
// date of birth, gender, email. Everything else a Student can carry — phone,
// address, blood group, religion, state of origin, nationality, photo,
// medical notes, notes — is deliberately NOT captured here any more. Those
// are the student's or guardian's own details to supply after they activate
// their portal account (Phase 6 / Slice 3), and making a school secretary
// re-key 13 columns per child at intake was the single biggest cost in this
// screen. `nationality` is not sent at all: `students.nationality` carries a
// DB-level `@default("Nigerian")`, so omitting it stores exactly what the
// old always-prefilled column did. The narrowed set is also what makes a
// roster usable on day one — an admission number to key on, a name to
// search, a DOB for age-banding, a gender for reporting.
//
// One explicit class/term choice applies to each new batch, using the same
// atomic placement contract as single-student creation. #630 adds optional
// guardian (name + phone) and key health columns (allergies, emergency
// phone) per row; the full health record is completed on the Health tab by
// owner/admin/health officer. Never default the class or send the
// school-wide roster to the disabled carry-over wizard.
//
// SPEED AFFORDANCES (2026-08-18) — the grid is meant to be driven from the
// keyboard, never the mouse:
//   * Paste a block straight out of Excel/Sheets into any cell: it spreads
//     across columns and down rows, creating rows as needed. Dates written
//     dd/mm/yyyy and genders typed "M"/"F"/"male" are normalised on the way
//     in, because that is what real school spreadsheets actually contain.
//   * Enter moves down the same column (spreadsheet muscle memory) and
//     appends a row when pressed on the last one.
//   * Typing in the last row auto-appends a fresh blank row, so there is
//     never a trip back to "Add row".
//   * Entirely blank rows are ignored on submit rather than failing
//     validation — which is what makes the auto-append safe.
//
// Validation runs by hand in the submit handler rather than through
// zodResolver: the resolver validates every row in the array, and the
// blank-trailing-row rule above is precisely a "don't validate this row"
// decision the resolver has no way to express.
//
// Submission (2026-10-12): POST /students/bulk, up to MAX_BULK_STUDENTS rows
// per request, all or nothing per request. It replaced a sequential loop of
// POST /students, one round trip per child (100 students took minutes). A
// repeated admission number is caught here before sending, and the server
// checks again and names each taken or repeated row in its 409, so the admin
// fixes exactly those rows and resubmits. Batches go one after another and
// stop at the first that fails, so the grid always knows which rows exist.
//
// A row that already succeeded is skipped on a later submit (re-clicking
// "Create students" after fixing a failed row's error only retries rows
// still idle/error) — created rows are never resubmitted or lost.

const GENDER_VALUES = ["MALE", "FEMALE", "OTHER"] as const;

const rowSchema = z.object({
  // Blank is allowed here; the submit pass requires it unless SchoolKit
  // numbers automatically (docs/modules/admission-numbers.md).
  admissionNumber: z.string().trim().max(40, "Too long"),
  firstName: z.string().trim().min(1, "Required").max(60, "Too long"),
  middleName: z.string().trim().max(60, "Too long"),
  lastName: z.string().trim().min(1, "Required").max(60, "Too long"),
  dateOfBirth: z
    .string()
    .min(1, "Required")
    .refine(validIntakeDate, "Invalid date"),
  gender: z.string().min(1, "Required").refine((v) => GENDER_VALUES.includes(v as typeof GENDER_VALUES[number]), "Choose a gender"),
  email: z
    .string()
    .trim()
    .max(254, "Too long")
    .refine(
      (v) => v === "" || z.string().email().safeParse(v).success,
      "Invalid email",
    ),
  // #630 optional admission columns.
  guardianFirstName: z.string().trim().max(60, "Too long"),
  guardianLastName: z.string().trim().max(60, "Too long"),
  guardianPhone: z.string().trim().max(30, "Too long"),
  allergies: z.string().trim().max(1000, "Too long"),
  emergencyContactPhone: z.string().trim().max(30, "Too long"),
}).superRefine((row, ctx) => {
  const parts = [row.guardianFirstName, row.guardianLastName, row.guardianPhone];
  if (parts.some((v) => v !== "") && parts.some((v) => v === "")) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["guardianPhone"],
      message: "Guardian needs first name, last name and phone, or leave all three empty",
    });
  }
});

type RowValues = z.infer<typeof rowSchema>;
type RowField = keyof RowValues;
type FormValues = { rows: RowValues[] };

/** Column order — drives paste spreading and Enter navigation. */
const COLUMNS = [
  "admissionNumber",
  "firstName",
  "middleName",
  "lastName",
  "dateOfBirth",
  "gender",
  "email",
  "guardianFirstName",
  "guardianLastName",
  "guardianPhone",
  "allergies",
  "emergencyContactPhone",
] as const satisfies readonly RowField[];

function emptyRow(): RowValues {
  return {
    admissionNumber: "",
    firstName: "",
    middleName: "",
    lastName: "",
    dateOfBirth: "",
    gender: "",
    email: "",
    guardianFirstName: "",
    guardianLastName: "",
    guardianPhone: "",
    allergies: "",
    emergencyContactPhone: "",
  };
}

function isBlankRow(row: RowValues | undefined): boolean {
  if (!row) return true;
  return COLUMNS.every((c) => (row[c] ?? "").trim() === "");
}

function emptyToUndefined(v: string): string | undefined {
  const t = v.trim();
  return t === "" ? undefined : t;
}

// Real school spreadsheets hold "M", "f", "Male" — not the enum. Anything
// unrecognised passes through untouched so the row shows a visible
// "Required" error rather than being silently coerced to the wrong gender.
function normalizeGender(raw: string): string {
  const v = raw.trim().toLowerCase();
  if (v === "m" || v === "male") return "MALE";
  if (v === "f" || v === "female") return "FEMALE";
  if (v === "o" || v === "other") return "OTHER";
  return raw.trim();
}

// <input type="date"> only accepts YYYY-MM-DD. Nigerian spreadsheets are
// overwhelmingly dd/mm/yyyy, so that is the one alternative translated here;
// anything else is left alone to fail validation loudly rather than being
// guessed at.
function normalizeDate(raw: string): string {
  const v = raw.trim();
  if (v === "") return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  const m = /^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{4})$/.exec(v);
  if (m) {
    const day = m[1]!.padStart(2, "0");
    const month = m[2]!.padStart(2, "0");
    return `${m[3]}-${month}-${day}`;
  }
  return v;
}

function normalizeCell(column: RowField, raw: string): string {
  if (column === "gender") return normalizeGender(raw);
  if (column === "dateOfBirth") return normalizeDate(raw);
  return raw.trim();
}

/**
 * Splits pasted clipboard text into a grid. Tab-delimited when the paste
 * contains tabs (which is how every spreadsheet copies); comma otherwise.
 */
function parseClipboardGrid(text: string): string[][] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
  const delimiter = text.includes("\t") ? "\t" : ",";
  return lines.map((line) => line.split(delimiter));
}

interface RowStatus {
  state: "idle" | "submitting" | "success" | "error";
  message?: string;
  studentId?: string;
}

const START_ROWS = 5;

export function BulkStudentForm({
  admissionNumbering = null,
  guidedReview = false,
}: {
  /** The school's numbering: on automatic, admission numbers may be left blank. */
  admissionNumbering?: AdmissionNumberSettingsDto | null;
  guidedReview?: boolean;
} = {}) {
  const { user, school, status: authStatus } = useAuth();
  const account = `${authStatus}:${school?.id ?? ""}:${user?.id ?? ""}`;
  const accountRef = useRef(account); accountRef.current = account;
  const mounted = useRef(true);
  const operation = useRef(false);
  const reviewResolve = useRef<((approved: boolean) => void) | null>(null);
  const [review, setReview] = useState<IntakeReview | null>(null);
  const [placementSummary, setPlacementSummary] = useState<PlacementSummary | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const decideReview = useCallback((approved: boolean) => {
    const resolve = reviewResolve.current; reviewResolve.current = null;
    setReview(null); resolve?.(approved);
  }, []);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; reviewResolve.current?.(false); reviewResolve.current = null; };
  }, []);
  useEffect(() => { decideReview(false); }, [account, decideReview]);
  const [serverSession, setServerSession] = useState<IntakeSession | null>(null);
  const [serverMode, setServerMode] = useState<"loading" | "on" | "off" | "error">(guidedReview ? "loading" : "off");
  const [availabilityAttempt, setAvailabilityAttempt] = useState(0);
  useEffect(() => {
    if (!guidedReview) return;
    let cancelled = false;
    const session = new IntakeSession(); setServerSession(session); setServerMode("loading");
    void intakeApi.availability().then(({ enabled }) => { if (!cancelled) setServerMode(enabled === true ? "on" : enabled === false ? "off" : "error"); })
      .catch((e) => { if (!cancelled) setServerMode(e instanceof ApiError && e.status === 404 ? "off" : "error"); });
    return () => { cancelled = true; session.dispose(); };
  }, [account, guidedReview, availabilityAttempt]);
  const numberHint = admissionNumberHint(admissionNumbering);
  const perClass = Boolean(numberHint) && admissionNumbering?.order === "CLASS";
  // Every numbering mode can place the batch. Per-class automatic numbers
  // additionally require a class when a row has no typed admission number.
  const [placement, setPlacement] = useState<PlacementValue | null | undefined>(undefined);
  const form = useForm<FormValues>({
    defaultValues: { rows: Array.from({ length: START_ROWS }, emptyRow) },
    mode: "onSubmit",
  });

  const { fields, append, remove } = useFieldArray({
    control: form.control,
    name: "rows",
  });

  const [rowStatus, setRowStatus] = useState<Record<string, RowStatus>>({});
  // #629: rows the server warned may already be on the roll (or repeat
  // another row here), mapped to grid rows for display. "Add anyway"
  // records the warned rows' field ids as confirmed and resubmits; the
  // submit pass turns them back into per-batch confirmDuplicateRows.
  // Field ids, not indexes, so earlier batches succeeding (and leaving
  // the pending set) cannot shift a confirmation onto the wrong child.
  // Any edit clears both: a changed row must warn on its own merits.
  const [duplicateWarning, setDuplicateWarning] = useState<{
    rows: {
      gridIndex: number;
      name: string;
      candidates: PossibleDuplicateStudent[];
      relatedGridIndexes: number[];
    }[];
  } | null>(null);
  const confirmedDuplicateIds = useRef<Set<string>>(new Set());
  const formRef = useRef<HTMLFormElement>(null);
  const clearDuplicateConfirmation = useCallback(() => {
    confirmedDuplicateIds.current.clear();
    setDuplicateWarning(null);
  }, []);
  const [submitting, setSubmitting] = useState(false);
  const [summary, setSummary] = useState<string | null>(null);
  const busy = submitting || review !== null || uncertain || (guidedReview && (serverMode === "loading" || serverMode === "error"));

  const createdCount = fields.filter(
    (f) => rowStatus[f.id]?.state === "success",
  ).length;
  // Keep the placement fixed even if a saved row is removed from the grid.
  const placementLocked = Object.values(rowStatus).some((status) => status.state === "success");
  // "Done" means every row that still holds data has been created — trailing
  // blank rows (the auto-appended spares) must not hold the state open.
  const allDone =
    createdCount > 0 &&
    fields.every(
      (f, i) =>
        rowStatus[f.id]?.state === "success" ||
        isBlankRow(form.getValues(`rows.${i}`)),
    );

  const focusCell = useCallback((rowIndex: number, colIndex: number) => {
    // Deferred a frame: when Enter appends a row, the target input does not
    // exist until React has flushed the new field array.
    requestAnimationFrame(() => {
      document
        .querySelector<HTMLElement>(`[data-cell="${rowIndex}:${colIndex}"]`)
        ?.focus();
    });
  }, []);

  // Typing anywhere in the last row means the user is still going, so keep
  // one spare row waiting below them.
  const ensureSpareRow = useCallback(
    (rowIndex: number) => {
      if (rowIndex === fields.length - 1) {
        append(emptyRow(), { shouldFocus: false });
      }
    },
    [append, fields.length],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent, rowIndex: number, colIndex: number) => {
      if (e.key !== "Enter") return;
      // A grid of inputs inside a <form>: Enter would otherwise submit.
      e.preventDefault();
      if (rowIndex === fields.length - 1) {
        append(emptyRow(), { shouldFocus: false });
      }
      focusCell(rowIndex + 1, colIndex);
    },
    [append, fields.length, focusCell],
  );

  const handlePaste = useCallback(
    (e: React.ClipboardEvent, rowIndex: number, colIndex: number) => {
      const text = e.clipboardData.getData("text/plain");
      // An ordinary single-value paste keeps the browser's own behaviour.
      if (!text || (!text.includes("\t") && !text.includes("\n"))) return;
      e.preventDefault();
      clearDuplicateConfirmation();

      const grid = parseClipboardGrid(text);
      const rowsNeeded = rowIndex + grid.length - fields.length;
      for (let i = 0; i < rowsNeeded; i++) {
        append(emptyRow(), { shouldFocus: false });
      }

      grid.forEach((cells, r) => {
        cells.forEach((value, c) => {
          const column = COLUMNS[colIndex + c];
          if (!column) return; // pasted wider than the grid — extra columns dropped
          form.setValue(
            `rows.${rowIndex + r}.${column}`,
            normalizeCell(column, value),
            { shouldDirty: true },
          );
        });
      });

      toast.success(
        `Pasted ${grid.length} row${grid.length === 1 ? "" : "s"} — check them, then create.`,
      );
    },
    [append, fields.length, form, clearDuplicateConfirmation],
  );

  const onSubmit = form.handleSubmit(async (values) => {
    if (operation.current || uncertain) return;
    operation.current = true;
    const expectedAccount = accountRef.current;
    try {
    form.clearErrors();

    // Blank rows are not an error — they are the spares the auto-append
    // leaves behind. Only rows the user actually typed in get validated.
    const liveIndexes = values.rows
      .map((row, i) => ({ row, i }))
      .filter(({ row }) => !isBlankRow(row))
      .map(({ i }) => i);

    if (liveIndexes.length === 0) {
      setSummary("Fill in at least one row first.");
      return;
    }

    let invalid = 0;
    for (const i of liveIndexes) {
      const parsed = rowSchema.safeParse(values.rows[i]);
      const needsNumber = !numberHint && (values.rows[i]?.admissionNumber ?? "").trim() === "";
      if (needsNumber) {
        form.setError(`rows.${i}.admissionNumber`, { type: "manual", message: "Required" });
        if (parsed.success) invalid++;
      }
      if (parsed.success) continue;
      invalid++;
      for (const issue of parsed.error.issues) {
        const column = issue.path[0] as RowField | undefined;
        if (!column) continue;
        form.setError(`rows.${i}.${column}`, {
          type: "manual",
          message: issue.message,
        });
      }
    }
    if (invalid > 0) {
      setSummary(
        `${invalid} row${invalid === 1 ? " needs" : "s need"} fixing — see the highlighted cells.`,
      );
      return;
    }

    // Rows still to create, in grid order. Created ones are never resent.
    const pending = liveIndexes.filter((i) => {
      const field = fields[i];
      return field ? rowStatus[field.id]?.state !== "success" : false;
    });
    const alreadySucceededBeforeThisPass = liveIndexes.length - pending.length;

    // A repeated admission number inside the grid is shown before anything is
    // sent: the whole request would be refused for it anyway.
    const repeats = repeatedAdmissionRows(pending.map((i) => values.rows[i]?.admissionNumber ?? ""));
    if (repeats.size > 0) {
      for (const [at, first] of repeats) {
        form.setError(`rows.${pending[at]!}.admissionNumber`, {
          type: "manual",
          message: `Same as row ${pending[first]! + 1}.`,
        });
      }
      setSummary(
        `${repeats.size} admission number${repeats.size === 1 ? " is" : "s are"} repeated — see the highlighted cells.`,
      );
      return;
    }

    if (placement === undefined) {
      setSummary("Choose a class for this batch, or choose to place the students later.");
      return;
    }

    if (
      perClass &&
      !placement &&
      pending.some((i) => (values.rows[i]?.admissionNumber ?? "").trim() === "")
    ) {
      setSummary("Choose the class for these students, so SchoolKit can number them per class.");
      return;
    }

    if (guidedReview && serverMode === "on" && serverSession) {
      if (placement && (!placement.termId || !placementSummary)) {
        setSummary("Choose the term for this class before reviewing."); return;
      }
      if (!pending.length) return;
      if (pending.length > MAX_BULK_STUDENTS) {
        setSummary(`Reviewed intake accepts up to ${MAX_BULK_STUDENTS} students at once. Split this class list into smaller batches; nothing has been saved.`); return;
      }
      setSubmitting(true); setSummary(null);
      const outcome = await serverSession.start({
        placement: placement ? { mode: "ENROL", ...placement } : { mode: "DEFER" },
        students: pending.map((i) => { const r = values.rows[i]!; return {
          admissionNumber: emptyToUndefined(r.admissionNumber), firstName: r.firstName.trim(),
          middleName: emptyToUndefined(r.middleName), lastName: r.lastName.trim(),
          dateOfBirth: new Date(r.dateOfBirth), gender: r.gender as CreateStudentInput["gender"], email: emptyToUndefined(r.email),
        }; }),
      });
      if (!outcome || !mounted.current || accountRef.current !== expectedAccount) return;
      setRowStatus((prev) => ({ ...prev, ...Object.fromEntries(outcome.students.map((r) => [fields[pending[r.index]!]!.id, { state: "success" as const, studentId: r.studentId }])) }));
      outcome.students.forEach((r) => form.setValue(`rows.${pending[r.index]!}.admissionNumber`, r.admissionNumber));
      const total = alreadySucceededBeforeThisPass + outcome.createdCount;
      setSummary(`All ${total} student${total === 1 ? "" : "s"} created.`);
      toast.success(`Created ${outcome.createdCount} student${outcome.createdCount === 1 ? "" : "s"}.`);
      return;
    }
    if (guidedReview && serverMode !== "off") { setSummary("Wait for the intake availability check, or retry it."); return; }

    if (guidedReview) {
      if (placement && (!placement.termId || !placementSummary)) {
        setSummary("Choose the term for this class before reviewing."); return;
      }
      if (!pending.length) return;
      const approved = await new Promise<boolean>((resolve) => {
        reviewResolve.current = resolve;
        setReview({ alreadySaved: alreadySucceededBeforeThisPass, placement: placement ? placementSummary : null,
          rows: pending.map((i) => {
            const row = values.rows[i]!;
            return { rowNumber: i + 1, admissionNumber: row.admissionNumber.trim(),
              name: [row.firstName, row.middleName, row.lastName].map((v) => v.trim()).filter(Boolean).join(" "),
              dateOfBirth: row.dateOfBirth, gender: row.gender, email: row.email.trim() };
          }) });
      });
      if (!approved || !mounted.current || accountRef.current !== expectedAccount) return;
    }
    setSubmitting(true);
    setSummary(null);
    setDuplicateWarning(null);
    let createdThisPass = 0;
    // Set when a request fails because the session is gone. Nothing more is
    // sent: every later batch would fail the same way.
    let terminalAuthFailure = false;
    let stoppedWith: string | null = null;
    let unknownOutcome = false;

    for (const batch of toBatches(pending, MAX_BULK_STUDENTS)) {
      if (!mounted.current || accountRef.current !== expectedAccount) break;
      const ids = batch.map((i) => fields[i]!.id);
      setRowStatus((prev) => ({
        ...prev,
        ...Object.fromEntries(ids.map((id) => [id, { state: "submitting" as const }])),
      }));

      // `nationality` is omitted deliberately — the column carries a DB
      // default of "Nigerian"; see the field-set note at the top of this file.
      const students: BulkCreateStudentsInput["students"] = batch.map((i) => {
        const row = values.rows[i]!;
        return {
          admissionNumber: emptyToUndefined(row.admissionNumber),
          firstName: row.firstName.trim(),
          middleName: emptyToUndefined(row.middleName),
          lastName: row.lastName.trim(),
          dateOfBirth: new Date(row.dateOfBirth),
          gender: row.gender as CreateStudentInput["gender"],
          email: emptyToUndefined(row.email),
          // #630: optional guardian + key health facts per row.
          ...(row.guardianPhone.trim()
            ? {
                guardian: {
                  firstName: row.guardianFirstName.trim(),
                  lastName: row.guardianLastName.trim(),
                  relationship: "GUARDIAN" as const,
                  phone: row.guardianPhone.trim(),
                  isPrimary: true,
                },
              }
            : {}),
          ...(row.allergies.trim() || row.emergencyContactPhone.trim()
            ? {
                health: {
                  allergies: emptyToUndefined(row.allergies),
                  emergencyContactPhone: emptyToUndefined(row.emergencyContactPhone),
                },
              }
            : {}),
        };
      });

      try {
        const confirmDuplicateRows = batch.flatMap((gridIndex, at) =>
          confirmedDuplicateIds.current.has(fields[gridIndex]!.id) ? [at] : [],
        );
        const { created } = await bulkCreateStudents({
          students,
          ...(placement ? { enrollment: placement } : {}),
          ...(confirmDuplicateRows.length > 0 ? { confirmDuplicateRows } : {}),
        });
        if (guidedReview && (created.length !== batch.length || created.some((student) => !student.id))) {
          throw new Error("The saved-row response did not match the submitted batch.");
        }
        setRowStatus((prev) => ({
          ...prev,
          ...Object.fromEntries(
            ids.map((id, k) => [id, { state: "success" as const, studentId: created[k]?.id }]),
          ),
        }));
        // Show the numbers SchoolKit gave, in the rows they went to.
        batch.forEach((gridIndex, k) => {
          const assigned = created[k]?.admissionNumber;
          if (assigned) form.setValue(`rows.${gridIndex}.admissionNumber`, assigned);
        });
        createdThisPass += created.length;
      } catch (error) {
        // A known refusal rolls back the batch. Transport/5xx failures have an
        // unknown outcome and lock retries below instead of claiming rollback.
        const statuses: Record<string, RowStatus> = Object.fromEntries(
          ids.map((id) => [id, { state: "idle" as const }]),
        );
        if (error instanceof ApiError && isTerminalAuthFailure(error)) {
          // The session is gone: send nothing more.
          terminalAuthFailure = true;
          for (const id of ids) statuses[id] = { state: "error", message: "Not saved — you were signed out." };
          setRowStatus((prev) => ({ ...prev, ...statuses }));
          break;
        }
        if (intakeOutcomeUnknown(error)) {
          unknownOutcome = true;
          setUncertain(true);
          for (const id of ids) statuses[id] = { state: "error", message: "Save outcome not confirmed. Check the roster." };
          setRowStatus((prev) => ({ ...prev, ...statuses }));
          stoppedWith = "The last save outcome could not be confirmed. Some or all of those students may already be saved. Check the roster before starting another intake. Retry is disabled to avoid duplicates.";
          break;
        }
        if (error instanceof ApiError && duplicateRows(error)) {
          const rows = duplicateRows(error)!;
          setDuplicateWarning({
            rows: rows.flatMap((row) => {
              const gridIndex = batch[row.index];
              if (gridIndex === undefined) return [];
              const student = students[row.index]!;
              return [{
                gridIndex,
                name: [student.firstName, student.middleName, student.lastName].filter(Boolean).join(" "),
                candidates: row.candidates,
                relatedGridIndexes: row.relatedIndexes.flatMap((at) =>
                  batch[at] === undefined ? [] : [batch[at]!],
                ),
              }];
            }),
          });
          for (const row of rows) {
            const gridIndex = batch[row.index];
            if (gridIndex === undefined) continue;
            statuses[fields[gridIndex]!.id] = {
              state: "error",
              message: "May already be on the roll — check below.",
            };
          }
          stoppedWith = `${rows.length} row${rows.length === 1 ? " may" : "s may"} already be on the roll, so ${
            batch.length === 1 ? "that row was" : `these ${batch.length} rows were`
          } not added. Check the warning below, then add anyway if they are different children.`;
        } else if (error instanceof ApiError && conflictRows(error)) {
          const rows = conflictRows(error)!;
          for (const { index, reason } of rows) {
            const gridIndex = batch[index];
            if (gridIndex === undefined) continue;
            const message = reason === "TAKEN" ? "Already in use." : "Repeated in this list.";
            form.setError(`rows.${gridIndex}.admissionNumber`, { type: "manual", message });
            statuses[fields[gridIndex]!.id] = {
              state: "error",
              message: reason === "TAKEN" ? "Admission number already in use." : "Admission number repeated.",
            };
          }
          stoppedWith = `${rows.length} admission number${rows.length === 1 ? " is" : "s are"} already in use, so ${
            batch.length === 1 ? "that row was" : `these ${batch.length} rows were`
          } not added. Fix the highlighted cells and submit again.`;
        } else {
          const message =
            error instanceof ApiError ? error.message : "Could not reach the server.";
          for (const id of ids) statuses[id] = { state: "error", message };
          stoppedWith = `${message} Nothing in this batch was added — submit again to retry.`;
        }
        setRowStatus((prev) => ({ ...prev, ...statuses }));
        break;
      }
    }

    setSubmitting(false);
    const totalSuccess = alreadySucceededBeforeThisPass + createdThisPass;
    if (createdThisPass > 0) {
      toast.success(
        `Created ${createdThisPass} student${createdThisPass === 1 ? "" : "s"}.`,
      );
    }
    const failedCount = liveIndexes.length - totalSuccess;
    setSummary(
      // The signed-out case gets its own sentence, not the generic "fix the
      // highlighted rows" one. Nothing here needs fixing and re-submitting
      // will not help — the credential is gone. What the user needs is the
      // COUNT that actually landed, because the redirect is about to take
      // this grid away and those students are real.
      unknownOutcome
        ? `${totalSuccess} confirmed saved. ${stoppedWith ?? ""}`
        : terminalAuthFailure
        ? partialSaveNotice(totalSuccess, liveIndexes.length)
        : failedCount > 0
          ? totalSuccess > 0
            ? `Created ${totalSuccess} of ${liveIndexes.length}. ${stoppedWith ?? ""}`
            : (stoppedWith ?? `None of the ${liveIndexes.length} rows were added.`)
          : `All ${totalSuccess} student${totalSuccess === 1 ? "" : "s"} created.`,
    );
    } finally { operation.current = false; if (mounted.current) setSubmitting(false); }
  });

  const addAnyway = () => {
    if (!duplicateWarning || busy) return;
    for (const row of duplicateWarning.rows) {
      const field = fields[row.gridIndex];
      if (field) confirmedDuplicateIds.current.add(field.id);
    }
    setDuplicateWarning(null);
    formRef.current?.requestSubmit();
  };

  return (
    <form ref={formRef} onSubmit={onSubmit} className="flex flex-col gap-4" noValidate>
      {guidedReview && serverSession && <ServerIntakeDialog session={serverSession} />}
      {guidedReview && serverMode === "loading" && <p role="status">Checking reviewed intake availability…</p>}
      {guidedReview && serverMode === "error" && <div role="alert"><p>Could not check intake availability. Your rows are unchanged.</p><Button type="button" variant="outline" onClick={() => setAvailabilityAttempt((v) => v + 1)}>Retry availability check</Button></div>}
      {guidedReview && <IntakeReviewDialog review={review} onDecision={decideReview} />}
      {numberHint && (
        <p className="text-xs text-muted-foreground">
          Leave the admission number blank and SchoolKit fills it in when you create the students.
        </p>
      )}
      <div className="flex flex-col gap-1">
        <p className="text-sm font-medium">Class for these students</p>
        <p className="text-xs text-muted-foreground">
          All students in this batch will be placed in the class and term you choose.
          Use a separate batch for each class, or choose to place them later.
        </p>
        <PlacementPicker
          value={placement}
          onChange={(next) => {
            clearDuplicateConfirmation();
            setPlacement(next);
          }}
          onUnavailable={() => setPlacement(null)}
          disabled={busy || placementLocked}
          requireExplicitTerm={guidedReview}
          onSummaryChange={setPlacementSummary}
        />
        {placementLocked && (
          <p className="text-xs text-muted-foreground">
            Keep this placement while retrying any remaining rows. Return to the roster
            and open a new grid for another class.
          </p>
        )}
      </div>
      {summary && (
        <div
          className={
            allDone
              ? "rounded-md border border-emerald-400/40 bg-emerald-50 p-3 text-sm text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200"
              : "rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900"
          }
        >
          <p>{summary}</p>
          {allDone && placement && (
            <p className="mt-1">They were also added to the class and term selected above.</p>
          )}
          {allDone && placement === null && (
            <p className="mt-1">They are not in a class yet. Open each student&apos;s Class history tab to place them later.</p>
          )}
        </div>
      )}

      {uncertain && <div role="alert" className="rounded-lg bg-amber-50 p-4 text-sm text-amber-950">
        <p className="font-medium">Check the roster before saving again</p>
        <p className="mt-1">The last response was lost or failed. Do not assume those students were not added. In particular, another save with automatic admission numbers could create duplicates.</p>
        <Link href="/students" className="mt-2 inline-block font-medium underline">Open the roster to check</Link>
      </div>}
      {guidedReview && allDone && <div className="rounded-lg bg-primary/5 p-4 text-sm">
        <p className="font-medium">Next: link parents and check class placement</p>
        <p className="mt-1">Use each saved student’s View link below to open their record. Their Guardians tab handles parent links and invitations; Class history shows their current and past classes. Nothing has been sent to parents.</p>
      </div>}
      {duplicateWarning && (
        <section
          role="alertdialog"
          aria-label="Possible duplicate students"
          className="flex flex-col gap-3 rounded-md border border-amber-300 bg-amber-50 p-4 text-amber-950 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100"
        >
          <div className="flex flex-col gap-1">
            <h2 className="font-medium">Some rows may already be on the roll</h2>
            <p className="text-sm">
              Nothing in this batch was added. If a row is the same child as the
              record shown, remove that row. If they are different children with
              the same name and date of birth, add anyway.
            </p>
          </div>
          <ul className="flex flex-col gap-2">
            {duplicateWarning.rows.map((row) => (
              <li
                key={row.gridIndex}
                className="rounded-md border border-amber-200 bg-background px-3 py-2 text-sm text-foreground dark:border-amber-900"
              >
                <p className="font-medium">Row {row.gridIndex + 1} — {row.name}</p>
                {row.candidates.map((c) => (
                  <p key={c.id} className="mt-1 flex flex-wrap items-center justify-between gap-2">
                    <span>
                      Already on the roll: {[c.firstName, c.middleName, c.lastName].filter(Boolean).join(" ")}
                      {" "}· {c.admissionNumber} · {c.dateOfBirth ? `born ${c.dateOfBirth.slice(0, 10)}` : "date of birth unknown"} ·{" "}
                      {c.status.charAt(0) + c.status.slice(1).toLowerCase()}
                    </span>
                    <Link
                      href={`/students/${c.id}`}
                      className="font-medium text-primary underline-offset-2 hover:underline"
                    >
                      Open existing
                    </Link>
                  </p>
                ))}
                {row.relatedGridIndexes.length > 0 && (
                  <p className="mt-1">
                    Same name and date of birth as row{row.relatedGridIndexes.length === 1 ? "" : "s"}{" "}
                    {row.relatedGridIndexes.map((i) => i + 1).join(", ")} in this list.
                  </p>
                )}
              </li>
            ))}
          </ul>
          <div className="flex gap-2">
            <Button type="button" variant="outline" onClick={clearDuplicateConfirmation} disabled={busy}>
              Keep editing
            </Button>
            <Button type="button" onClick={addAnyway} disabled={busy}>
              Add anyway
            </Button>
          </div>
        </section>
      )}
      <div className="overflow-x-auto rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-8">#</TableHead>
              <TableHead className="min-w-36">Admission #</TableHead>
              <TableHead className="min-w-32">First name</TableHead>
              <TableHead className="min-w-28">Middle</TableHead>
              <TableHead className="min-w-32">Last name</TableHead>
              <TableHead className="min-w-36">DOB</TableHead>
              <TableHead className="min-w-28">Gender</TableHead>
              <TableHead className="min-w-44">
                Email{" "}
                <span className="font-normal normal-case text-muted-foreground">
                  (optional)
                </span>
              </TableHead>
              <TableHead className="min-w-32">Guardian first name</TableHead>
              <TableHead className="min-w-32">Guardian last name</TableHead>
              <TableHead className="min-w-36">Guardian phone</TableHead>
              <TableHead className="min-w-44">Allergies (health)</TableHead>
              <TableHead className="min-w-36">Emergency phone</TableHead>
              <TableHead className="min-w-32">Status</TableHead>
              <TableHead className="w-8" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {fields.map((field, index) => {
              const status = rowStatus[field.id];
              const isLocked =
                status?.state === "success" || status?.state === "submitting" || busy;
              const rowErrors = form.formState.errors.rows?.[index];

              // Wires each cell into the grid behaviours: paste spreading,
              // Enter-moves-down, and auto-append on the last row.
              const cell = (column: RowField) => {
                const colIndex = COLUMNS.indexOf(column);
                return {
                  "data-cell": `${index}:${colIndex}`,
                  disabled: isLocked,
                  "aria-invalid": Boolean(rowErrors?.[column]),
                  onKeyDown: (e: React.KeyboardEvent) =>
                    handleKeyDown(e, index, colIndex),
                  onPaste: (e: React.ClipboardEvent) =>
                    handlePaste(e, index, colIndex),
                  ...form.register(`rows.${index}.${column}`, {
                    onChange: () => {
                      clearDuplicateConfirmation();
                      ensureSpareRow(index);
                    },
                  }),
                };
              };

              const cellError = (column: RowField) =>
                rowErrors?.[column] ? (
                  <p className="mt-0.5 text-xs text-destructive">
                    {rowErrors[column]?.message}
                  </p>
                ) : null;

              return (
                <TableRow key={field.id}>
                  <TableCell className="text-xs text-muted-foreground">
                    {index + 1}
                  </TableCell>
                  <TableCell>
                    <Input
                      className="h-8 min-w-32 text-xs"
                      placeholder={numberHint ? "Auto" : "2025/JSS1/001"}
                      {...cell("admissionNumber")}
                    />
                    {cellError("admissionNumber")}
                  </TableCell>
                  <TableCell>
                    <Input className="h-8 min-w-28 text-xs" {...cell("firstName")} />
                    {cellError("firstName")}
                  </TableCell>
                  <TableCell>
                    <Input className="h-8 min-w-24 text-xs" {...cell("middleName")} />
                    {cellError("middleName")}
                  </TableCell>
                  <TableCell>
                    <Input className="h-8 min-w-28 text-xs" {...cell("lastName")} />
                    {cellError("lastName")}
                  </TableCell>
                  <TableCell>
                    <Input
                      type="date"
                      className="h-8 min-w-32 text-xs"
                      {...cell("dateOfBirth")}
                    />
                    {cellError("dateOfBirth")}
                  </TableCell>
                  <TableCell>
                    <select
                      className="h-8 min-w-24 rounded-md border border-input bg-background px-2 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      {...cell("gender")}
                    >
                      <option value="">Select…</option>
                      {GENDER_VALUES.map((g) => (
                        <option key={g} value={g}>
                          {g.charAt(0) + g.slice(1).toLowerCase()}
                        </option>
                      ))}
                    </select>
                    {cellError("gender")}
                  </TableCell>
                  <TableCell>
                    <Input
                      type="email"
                      className="h-8 min-w-40 text-xs"
                      {...cell("email")}
                    />
                    {cellError("email")}
                  </TableCell>
                  {(["guardianFirstName", "guardianLastName", "guardianPhone", "allergies", "emergencyContactPhone"] as const).map(
                    (column) => (
                      <TableCell key={column}>
                        <Input className="h-8 min-w-28 text-xs" {...cell(column)} />
                        {cellError(column)}
                      </TableCell>
                    ),
                  )}
                  <TableCell>
                    {status?.state === "submitting" && (
                      <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                    )}
                    {status?.state === "success" && (
                      <div className="flex flex-col gap-0.5">
                        <Badge variant="success">
                          <Check className="mr-1 h-3 w-3" />
                          Created
                        </Badge>
                        {status.studentId && (
                          <Link
                            href={`/students/${status.studentId}`}
                            className="text-xs text-primary underline-offset-2 hover:underline"
                          >
                            View
                          </Link>
                        )}
                      </div>
                    )}
                    {status?.state === "error" && (
                      <div className="flex items-start gap-1 text-xs text-destructive">
                        <AlertCircle className="mt-0.5 h-3 w-3 shrink-0" />
                        <span>{status.message}</span>
                      </div>
                    )}
                    {(!status || status.state === "idle") && (
                      <span className="text-xs text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-8 w-8 p-0 text-muted-foreground hover:text-destructive"
                      disabled={busy || fields.length <= 1}
                      onClick={() => {
                        clearDuplicateConfirmation();
                        remove(index);
                      }}
                      title="Remove row"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => append(emptyRow(), { shouldFocus: false })}
          >
            <Plus className="mr-1 h-4 w-4" />
            Add row
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() =>
              append(Array.from({ length: 10 }, emptyRow), { shouldFocus: false })
            }
          >
            +10 rows
          </Button>
        </div>

        <div className="flex gap-2">
          {allDone ? (
            <Button asChild>
              <Link href="/students">View roster</Link>
            </Button>
          ) : (
            <Button type="submit" disabled={busy}>
              {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
              {submitting ? "Creating…" : guidedReview ? "Review students" : "Create students"}
            </Button>
          )}
        </div>
      </div>
    </form>
  );
}
