"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { ChevronDown, ChevronRight, Loader2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";

import { PlacementPicker, type PlacementValue } from "./placement-picker";
import { z } from "zod";

import {
  POSSIBLE_DUPLICATE_STUDENT_CODE,
  type AdmissionNumberSettingsDto,
  type CreateStudentInput,
  type PossibleDuplicateStudent,
  type StudentDto,
  type UpdateStudentInput,
} from "@school-kit/types";

import { admissionNumberHint } from "./admission-numbers";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiError } from "@/lib/api-client";
import {
  createStudent,
  updateStudent,
} from "@/lib/students/students-api";
import { StudentStatusBadge } from "@/components/students/student-status-badge";

interface Props {
  /** Existing student when editing; absent on create. */
  existing?: StudentDto;
  /**
   * The school's numbering, on create (docs/modules/admission-numbers.md).
   * On automatic numbering the admission number may be left blank.
   */
  admissionNumbering?: AdmissionNumberSettingsDto | null;
}

// FORM-CLASS PROTECTION (slice-10 cp3 / slice-11 cp4 discipline, applied here
// in the slice-4-form empty-optional fix):
//   (a) A LOCAL schema that matches FormValues EXACTLY — all strings. It is NOT
//       the strict API body schema (`createStudentSchema`), whose optional
//       fields are `.min(1)…optional()` / `.email()` / `.url()` and therefore
//       REJECT the empty string a blank input carries. Reusing it as the
//       resolver silently blocked submit (most fields rendered no error). The
//       local schema lets optionals be "" and validates format only when
//       non-empty (deferred.md empty-optional pattern). Because the resolver's
//       output type === FormValues, there is NO `as never` cast.
//   (b) A root error block AND a per-field error render for every field — a
//       failed submit can never silently no-op.
//   (c) "" → undefined coercion for optional fields happens on submit; the API
//       stores them as nullable text, never empty string.

const GENDER_VALUES = ["MALE", "FEMALE", "OTHER"] as const;

// Validates an optional free-text field: "" is allowed; otherwise length-capped.
const optionalText = (max: number) => z.string().trim().max(max);

const studentFormSchema = z.object({
  // Required unless SchoolKit numbers automatically: checked on submit,
  // where the school's setting is known.
  admissionNumber: z.string().trim().max(40, "Admission number is too long."),
  firstName: z.string().trim().min(1, "First name is required.").max(60),
  middleName: optionalText(60),
  lastName: z.string().trim().min(1, "Last name is required.").max(60),
  dateOfBirth: z
    .string()
    .min(1, "Date of birth is required.")
    .refine(
      (v) => !Number.isNaN(new Date(v).getTime()),
      "Enter a valid date.",
    ),
  gender: z.string().min(1, "Select a gender."),
  photoUrl: z
    .string()
    .trim()
    .max(500)
    .refine(
      (v) => v === "" || z.string().url().safeParse(v).success,
      "Enter a valid URL (including https://).",
    ),
  address: optionalText(500),
  phone: optionalText(30),
  email: z
    .string()
    .trim()
    .max(254)
    .refine(
      (v) => v === "" || z.string().email().safeParse(v).success,
      "Enter a valid email address.",
    ),
  religion: optionalText(40),
  stateOfOrigin: optionalText(40),
  nationality: optionalText(40),
  notes: optionalText(2000),
});

type FormValues = z.infer<typeof studentFormSchema>;

function toIsoDate(value: string | Date | null): string {
  // API returns dateOfBirth as "YYYY-MM-DDT00:00:00.000Z" (Prisma DATE → Date),
  // or null when it is not known yet (name+class+gender import).
  // For <input type="date"> we need a bare YYYY-MM-DD; unknown stays blank.
  if (!value) return "";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return value.slice(0, 10);
}

function emptyToUndefined(v: string): string | undefined {
  const t = v.trim();
  return t === "" ? undefined : t;
}

function defaultValues(existing?: StudentDto): FormValues {
  return {
    admissionNumber: existing?.admissionNumber ?? "",
    firstName: existing?.firstName ?? "",
    middleName: existing?.middleName ?? "",
    lastName: existing?.lastName ?? "",
    dateOfBirth: existing ? toIsoDate(existing.dateOfBirth) : "",
    gender: existing?.gender ?? "",
    photoUrl: existing?.photoUrl ?? "",
    address: existing?.address ?? "",
    phone: existing?.phone ?? "",
    email: existing?.email ?? "",
    religion: existing?.religion ?? "",
    stateOfOrigin: existing?.stateOfOrigin ?? "",
    nationality: existing?.nationality ?? "Nigerian",
    notes: existing?.notes ?? "",
  };
}

// The fields the school actually needs at intake. Everything else on a
// Student is the student's or guardian's own detail to fill in from their
// portal after activation (Phase 6 / Slice 3), so on CREATE the rest of the
// form starts collapsed rather than confronting a secretary with 16 inputs
// per child. Nothing is removed — the disclosure below still holds every
// field, and EDIT opens it automatically whenever any of them already has a
// value, so no existing data is ever hidden behind a closed section.
const EXTRA_DETAIL_FIELDS = [
  "phone",
  "address",
  "stateOfOrigin",
  "religion",
  "photoUrl",
  "notes",
] as const satisfies readonly (keyof FormValues)[];

function hasExtraDetails(values: FormValues): boolean {
  return EXTRA_DETAIL_FIELDS.some((f) => values[f].trim() !== "");
}

/** The candidates a POSSIBLE_DUPLICATE_STUDENT 409 names, or null. */
function duplicateCandidates(error: ApiError): PossibleDuplicateStudent[] | null {
  if (error.status !== 409 || error.code !== POSSIBLE_DUPLICATE_STUDENT_CODE) return null;
  const candidates = (error.details as { candidates?: unknown } | undefined)?.candidates;
  if (!Array.isArray(candidates)) return null;
  return candidates.filter(
    (c): c is PossibleDuplicateStudent =>
      typeof c === "object" && c !== null &&
      typeof (c as PossibleDuplicateStudent).id === "string" &&
      typeof (c as PossibleDuplicateStudent).admissionNumber === "string" &&
      typeof (c as PossibleDuplicateStudent).firstName === "string" &&
      typeof (c as PossibleDuplicateStudent).lastName === "string",
  );
}

export function StudentForm({ existing, admissionNumbering }: Props) {
  const numberHint = existing ? null : admissionNumberHint(admissionNumbering ?? null);
  const router = useRouter();
  // Placement is offered only when CREATING. Editing a student is not where
  // enrollment changes belong — that lives on the student's Enrollments tab,
  // which handles transfers and withdrawals the form knows nothing about.
  //
  // `undefined` = unanswered, `null` = "not yet" chosen explicitly. The
  // distinction is the whole point: an unanswered form must not silently
  // create an unplaced student when the admin simply did not scroll.
  const [placement, setPlacement] = useState<PlacementValue | null | undefined>(undefined);
  // Set only when a submit was BLOCKED for an unanswered placement. A plain
  // "unanswered" flag would paint the field red before the admin has done
  // anything, which reads as an error they caused rather than a question.
  const [placementBlocked, setPlacementBlocked] = useState(false);
  const [creationRequestId] = useState(() => crypto.randomUUID());
  // #629: set when the server warns this may already be on the roll. Holds
  // the exact payload that warned (same creationRequestId), so "Create
  // anyway" resubmits that request with confirmDuplicate. Editing the form
  // clears it — a changed record must warn (or not) on its own merits.
  const [duplicateWarning, setDuplicateWarning] = useState<{
    candidates: PossibleDuplicateStudent[];
    payload: CreateStudentInput;
  } | null>(null);
  const [confirmingDuplicate, setConfirmingDuplicate] = useState(false);
  // #630: guardian + health at admission (create only, both optional).
  const [guardian, setGuardian] = useState({ firstName: "", lastName: "", relationship: "GUARDIAN", phone: "", email: "" });
  const [health, setHealth] = useState({
    allergies: "", conditions: "", medication: "", bloodGroup: "",
    emergencyContactName: "", emergencyContactPhone: "", emergencyContactRelationship: "",
    doctorNotes: "", consentStatus: "NOT_ASKED",
  });
  const form = useForm<FormValues>({
    resolver: zodResolver(studentFormSchema),
    defaultValues: defaultValues(existing),
    mode: "onSubmit",
  });

  const [showExtras, setShowExtras] = useState(() =>
    hasExtraDetails(defaultValues(existing)),
  );

  // Point (b) of the form-class protection above, extended for the collapsed
  // section: if validation fails on a field inside it, open it — otherwise the
  // submit would look like a silent no-op with the error rendered off-screen.
  const onInvalid = (errors: Record<string, unknown>) => {
    if (EXTRA_DETAIL_FIELDS.some((f) => f in errors)) setShowExtras(true);
  };

  // REQUIRED CHOICE, not a required field. The admin must answer — a class or
  // an explicit "not yet" — but "not yet" is a legitimate answer, because a
  // school mid-admission genuinely holds students who are not placed yet
  // (student-import-enrollment.md D5). Making placement mandatory would remove
  // a state the CSV import still permits.
  const placementUnanswered = !existing && placement === undefined;

  const handleSaveError = (error: unknown) => {
    if (error instanceof ApiError) {
      if (error.code === "ADMISSION_NUMBER_TAKEN") {
        form.setError("admissionNumber", {
          type: "manual",
          message: "A student with that admission number already exists.",
        });
      } else if (
        error.code === "ADMISSION_NUMBER_REQUIRED" ||
        error.code === "ADMISSION_NUMBER_NEEDS_CLASS" ||
        error.code === "ADMISSION_NUMBERS_EXHAUSTED" ||
        error.code === "ADMISSION_FORMAT_INVALID"
      ) {
        form.setError("admissionNumber", { type: "manual", message: error.message });
      } else {
        form.setError("root", { type: "manual", message: error.message });
      }
    } else {
      form.setError("root", {
        type: "manual",
        message: "Could not reach the server. Try again.",
      });
    }
  };

  const submitCreate = async (payload: CreateStudentInput) => {
    try {
      const created = await createStudent(payload);
      setDuplicateWarning(null);
      toast.success(
        payload.enrollment
          ? "Student created and added to their class."
          : "Student created. They are not in a class yet — you can add them to one from their student page.",
      );
      router.push(`/students/${created.id}`);
      router.refresh();
    } catch (error) {
      if (error instanceof ApiError) {
        const candidates = duplicateCandidates(error);
        if (candidates && candidates.length > 0) {
          setDuplicateWarning({ candidates, payload });
          return;
        }
      }
      handleSaveError(error);
    }
  };

  const createAnyway = async () => {
    if (!duplicateWarning || confirmingDuplicate) return;
    setConfirmingDuplicate(true);
    try {
      await submitCreate({ ...duplicateWarning.payload, confirmDuplicate: true });
    } finally {
      setConfirmingDuplicate(false);
    }
  };

  const onSubmit = form.handleSubmit(async (values) => {
    if (values.admissionNumber.trim() === "" && !numberHint) {
      form.setError("admissionNumber", { type: "manual", message: "Admission number is required." });
      return;
    }
    if (placementUnanswered) {
      setPlacementBlocked(true);
      form.setError("root", {
        type: "manual",
        message: "Choose a class for this student, or choose “Not yet”.",
      });
      return;
    }
    // Optional blanks map to `undefined` (absent from the JSON body) rather
    // than null — matches the existing slice patterns. The local schema has
    // already guaranteed required fields are present and formats are valid.
    // #630: guardian is all-or-nothing; a half-filled guardian is a typo,
    // not a choice to skip. Health fields are each optional.
    const guardianFilled = [guardian.firstName, guardian.lastName, guardian.phone].some((v) => v.trim() !== "");
    if (!existing && guardianFilled && [guardian.firstName, guardian.lastName, guardian.phone].some((v) => v.trim() === "")) {
      form.setError("root", {
        type: "manual",
        message: "For the guardian, fill in first name, last name and phone — or leave the guardian section empty.",
      });
      return;
    }
    const healthEntries = Object.entries(health).filter(([k, v]) => k !== "consentStatus" && v.trim() !== "");
    const payload: CreateStudentInput = {
      admissionNumber: emptyToUndefined(values.admissionNumber),
      firstName: values.firstName.trim(),
      middleName: emptyToUndefined(values.middleName),
      lastName: values.lastName.trim(),
      dateOfBirth: new Date(values.dateOfBirth),
      gender: values.gender as CreateStudentInput["gender"],
      photoUrl: emptyToUndefined(values.photoUrl),
      address: emptyToUndefined(values.address),
      phone: emptyToUndefined(values.phone),
      email: emptyToUndefined(values.email),
      religion: emptyToUndefined(values.religion),
      stateOfOrigin: emptyToUndefined(values.stateOfOrigin),
      nationality: emptyToUndefined(values.nationality) ?? "Nigerian",
      notes: emptyToUndefined(values.notes),
      ...(!existing ? { creationRequestId } : {}),
      ...(!existing && guardianFilled
        ? {
            guardian: {
              firstName: guardian.firstName.trim(),
              lastName: guardian.lastName.trim(),
              relationship: guardian.relationship as NonNullable<CreateStudentInput["guardian"]>["relationship"],
              phone: guardian.phone.trim(),
              email: emptyToUndefined(guardian.email),
              isPrimary: true,
            },
          }
        : {}),
      ...(!existing && (healthEntries.length > 0 || health.consentStatus !== "NOT_ASKED")
        ? {
            health: {
              ...(Object.fromEntries(healthEntries.map(([k, v]) => [k, v.trim()])) as NonNullable<
                CreateStudentInput["health"]
              >),
              consentStatus: health.consentStatus as NonNullable<CreateStudentInput["health"]>["consentStatus"],
            },
          }
        : {}),
      ...(existing || !placement ? {} : { enrollment: placement }),
    };

    if (existing) {
      try {
        // PATCH accepts the same field shape; UpdateStudentInput is a
        // structural subset of CreateStudentInput.
        const saved = await updateStudent(existing.id, payload as UpdateStudentInput);
        toast.success("Student updated.");
        router.push(`/students/${saved.id}`);
        router.refresh();
      } catch (error) {
        handleSaveError(error);
      }
    } else {
      await submitCreate(payload);
    }
  }, onInvalid);

  return (
    <form onSubmit={onSubmit} onChange={() => setDuplicateWarning(null)} className="flex flex-col gap-6" noValidate>
      {form.formState.errors.root && (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
          {form.formState.errors.root.message}
        </div>
      )}

      {existing && (
        <section className="flex items-center justify-between rounded-md border bg-muted/30 px-4 py-3">
          <div className="flex flex-col gap-0.5 text-sm">
            <span className="font-medium">Current status</span>
            <span className="text-xs text-muted-foreground">
              Use the actions on the detail page to withdraw, graduate, or
              reactivate this student.
            </span>
          </div>
          <StudentStatusBadge status={existing.status} />
        </section>
      )}

      <section className="flex flex-col gap-4">
        <div className="flex flex-col gap-0.5">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
            Student details
          </h2>
          <p className="text-xs text-muted-foreground">
            All that&apos;s needed to create the record. Contact and bio details
            can be filled in later — by you, or by the student and guardian from
            their own portal.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <div className="flex flex-col gap-1">
            <Label htmlFor="student-admissionNumber">
              Admission number
              {numberHint && <span className="font-normal text-muted-foreground"> (optional)</span>}
            </Label>
            <Input
              id="student-admissionNumber"
              autoFocus={!existing && !numberHint}
              placeholder={numberHint ? "Assigned automatically" : "2025/JSS1/001"}
              {...form.register("admissionNumber")}
              aria-invalid={Boolean(form.formState.errors.admissionNumber)}
            />
            {form.formState.errors.admissionNumber ? (
              <p className="text-sm text-destructive">
                {form.formState.errors.admissionNumber.message}
              </p>
            ) : (
              numberHint && <p className="text-xs text-muted-foreground">{numberHint}</p>
            )}
          </div>

          <div className="flex flex-col gap-1">
            <Label htmlFor="student-dateOfBirth">Date of birth</Label>
            <Input
              id="student-dateOfBirth"
              type="date"
              {...form.register("dateOfBirth")}
              aria-invalid={Boolean(form.formState.errors.dateOfBirth)}
            />
            {form.formState.errors.dateOfBirth && (
              <p className="text-sm text-destructive">
                {form.formState.errors.dateOfBirth.message}
              </p>
            )}
          </div>

          <div className="flex flex-col gap-1">
            <Label htmlFor="student-firstName">First name</Label>
            <Input
              id="student-firstName"
              {...form.register("firstName")}
              aria-invalid={Boolean(form.formState.errors.firstName)}
            />
            {form.formState.errors.firstName && (
              <p className="text-sm text-destructive">
                {form.formState.errors.firstName.message}
              </p>
            )}
          </div>

          <div className="flex flex-col gap-1">
            <Label htmlFor="student-lastName">Last name</Label>
            <Input
              id="student-lastName"
              {...form.register("lastName")}
              aria-invalid={Boolean(form.formState.errors.lastName)}
            />
            {form.formState.errors.lastName && (
              <p className="text-sm text-destructive">
                {form.formState.errors.lastName.message}
              </p>
            )}
          </div>

          <div className="flex flex-col gap-1">
            <Label htmlFor="student-middleName">Middle name (optional)</Label>
            <Input
              id="student-middleName"
              {...form.register("middleName")}
              aria-invalid={Boolean(form.formState.errors.middleName)}
            />
            {form.formState.errors.middleName && (
              <p className="text-sm text-destructive">
                {form.formState.errors.middleName.message}
              </p>
            )}
          </div>

          <div className="flex flex-col gap-1">
            <Label htmlFor="student-gender">Gender</Label>
            <select
              id="student-gender"
              className="h-10 rounded-md border border-input bg-background px-3 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              {...form.register("gender")}
              aria-invalid={Boolean(form.formState.errors.gender)}
            >
              <option value="">Select…</option>
              {GENDER_VALUES.map((g) => (
                <option key={g} value={g}>
                  {g.charAt(0) + g.slice(1).toLowerCase()}
                </option>
              ))}
            </select>
            {form.formState.errors.gender && (
              <p className="text-sm text-destructive">
                {form.formState.errors.gender.message}
              </p>
            )}
          </div>

          <div className="flex flex-col gap-1 md:col-span-2">
            <Label htmlFor="student-email">Email (optional)</Label>
            <Input
              id="student-email"
              type="email"
              {...form.register("email")}
              aria-invalid={Boolean(form.formState.errors.email)}
            />
            <p className="text-xs text-muted-foreground">
              Used later to invite the student to their own portal.
            </p>
            {form.formState.errors.email && (
              <p className="text-sm text-destructive">
                {form.formState.errors.email.message}
              </p>
            )}
          </div>
        </div>
      </section>

      {/* Placement — creation only. See placement-picker.tsx for why there is
          no pre-selected class. */}
      {!existing && (
        <section className="flex flex-col gap-3 rounded-md border bg-card p-4">
          <div className="flex flex-col gap-1">
            <h2 className="font-medium">Class</h2>
            <p className="text-sm text-muted-foreground">
              Registers, results and invoices are all built per class, so a student only
              appears on them once they are in one.
            </p>
          </div>
          <PlacementPicker
            value={placement}
            onChange={(next) => {
              setDuplicateWarning(null);
              setPlacement(next);
              setPlacementBlocked(false);
            }}
            onUnavailable={() => {
              setPlacement(null);
              setPlacementBlocked(false);
            }}
            disabled={form.formState.isSubmitting}
          />
          {placementBlocked && (
            <p className="text-sm text-destructive">
              Choose a class, or choose &ldquo;Not yet&rdquo; — whichever is right. This is
              asked rather than assumed so nobody is put in the wrong class by accident.
            </p>
          )}
        </section>
      )}

      <section className="flex flex-col gap-4">
        <button
          type="button"
          onClick={() => setShowExtras((v) => !v)}
          aria-expanded={showExtras}
          aria-controls="student-extra-details"
          className="flex w-fit items-center gap-1 text-sm font-semibold uppercase tracking-wide text-muted-foreground transition-colors hover:text-foreground"
        >
          {showExtras ? (
            <ChevronDown className="h-4 w-4" />
          ) : (
            <ChevronRight className="h-4 w-4" />
          )}
          More details (optional)
        </button>

        {/* Kept mounted (not conditionally rendered) so react-hook-form keeps
            registering these fields — collapsing the section must never drop a
            value the user already typed, or one loaded from an existing
            student. `hidden` is expressed as a class, not the attribute: the
            attribute's UA `display:none` loses to Tailwind's `grid`. */}
        <div
          id="student-extra-details"
          className={
            showExtras ? "grid grid-cols-1 gap-4 md:grid-cols-2" : "hidden"
          }
        >
          <div className="flex flex-col gap-1">
            <Label htmlFor="student-phone">Phone (optional)</Label>
            <Input
              id="student-phone"
              type="tel"
              {...form.register("phone")}
              aria-invalid={Boolean(form.formState.errors.phone)}
            />
            {form.formState.errors.phone && (
              <p className="text-sm text-destructive">
                {form.formState.errors.phone.message}
              </p>
            )}
          </div>

          <div className="flex flex-col gap-1 md:col-span-2">
            <Label htmlFor="student-address">Address (optional)</Label>
            <Input
              id="student-address"
              {...form.register("address")}
              aria-invalid={Boolean(form.formState.errors.address)}
            />
            {form.formState.errors.address && (
              <p className="text-sm text-destructive">
                {form.formState.errors.address.message}
              </p>
            )}
          </div>

          <div className="flex flex-col gap-1">
            <Label htmlFor="student-stateOfOrigin">State of origin (optional)</Label>
            <Input
              id="student-stateOfOrigin"
              placeholder="Lagos"
              {...form.register("stateOfOrigin")}
              aria-invalid={Boolean(form.formState.errors.stateOfOrigin)}
            />
            {form.formState.errors.stateOfOrigin && (
              <p className="text-sm text-destructive">
                {form.formState.errors.stateOfOrigin.message}
              </p>
            )}
          </div>

          <div className="flex flex-col gap-1">
            <Label htmlFor="student-nationality">Nationality</Label>
            <Input
              id="student-nationality"
              {...form.register("nationality")}
              aria-invalid={Boolean(form.formState.errors.nationality)}
            />
            {form.formState.errors.nationality && (
              <p className="text-sm text-destructive">
                {form.formState.errors.nationality.message}
              </p>
            )}
          </div>

          <div className="flex flex-col gap-1">
            <Label htmlFor="student-religion">Religion (optional)</Label>
            <Input
              id="student-religion"
              {...form.register("religion")}
              aria-invalid={Boolean(form.formState.errors.religion)}
            />
            {form.formState.errors.religion && (
              <p className="text-sm text-destructive">
                {form.formState.errors.religion.message}
              </p>
            )}
          </div>

          <div className="flex flex-col gap-1 md:col-span-2">
            <Label htmlFor="student-photoUrl">Photo URL (optional)</Label>
            <Input
              id="student-photoUrl"
              type="url"
              placeholder="https://…"
              {...form.register("photoUrl")}
              aria-invalid={Boolean(form.formState.errors.photoUrl)}
            />
            <p className="text-xs text-muted-foreground">
              Paste a link to an image. Uploading a photo directly is coming soon.
            </p>
            {form.formState.errors.photoUrl && (
              <p className="text-sm text-destructive">
                {form.formState.errors.photoUrl.message}
              </p>
            )}
          </div>

          <div className="flex flex-col gap-1 md:col-span-2">
            <Label htmlFor="student-notes">Notes (optional)</Label>
            <textarea
              id="student-notes"
              rows={3}
              className="rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              {...form.register("notes")}
              aria-invalid={Boolean(form.formState.errors.notes)}
            />
            {form.formState.errors.notes && (
              <p className="text-sm text-destructive">
                {form.formState.errors.notes.message}
              </p>
            )}
          </div>
        </div>
      </section>


      {!existing && (
        <section className="flex flex-col gap-4 rounded-md border p-4">
          <div className="flex flex-col gap-0.5">
            <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">Guardian (optional)</h2>
            <p className="text-xs text-muted-foreground">
              Add the parent or guardian now, or leave this empty and add them later from the student page.
            </p>
          </div>
          <div className="grid gap-4 md:grid-cols-2">
            {(
              [
                ["firstName", "Guardian first name"],
                ["lastName", "Guardian last name"],
                ["phone", "Guardian phone"],
                ["email", "Guardian email (optional)"],
              ] as const
            ).map(([key, label]) => (
              <div key={key} className="flex flex-col gap-1">
                <Label htmlFor={`guardian-${key}`}>{label}</Label>
                <Input
                  id={`guardian-${key}`}
                  value={guardian[key]}
                  onChange={(e) => setGuardian({ ...guardian, [key]: e.target.value })}
                />
              </div>
            ))}
            <div className="flex flex-col gap-1">
              <Label htmlFor="guardian-relationship">Relationship to the student</Label>
              <select
                id="guardian-relationship"
                value={guardian.relationship}
                onChange={(e) => setGuardian({ ...guardian, relationship: e.target.value })}
                className="h-10 rounded-md border border-input bg-background px-3 text-sm"
              >
                {["FATHER", "MOTHER", "GUARDIAN", "UNCLE", "AUNT", "GRANDPARENT", "SIBLING", "OTHER"].map((r) => (
                  <option key={r} value={r}>
                    {r.charAt(0) + r.slice(1).toLowerCase()}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </section>
      )}

      {!existing && (
        <section className="flex flex-col gap-4 rounded-md border p-4">
          <div className="flex flex-col gap-0.5">
            <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
              Health information (optional)
            </h2>
            <p className="text-xs text-muted-foreground">
              Only the owner, admins and the health officer can see this. Teachers and parents cannot. Leave anything
              you do not know empty — it can be added later.
            </p>
          </div>
          <div className="grid gap-4 md:grid-cols-2">
            {(
              [
                ["allergies", "Allergies", "For example: peanuts, penicillin"],
                ["conditions", "Health conditions", "For example: asthma"],
                ["medication", "Medication", "What they take, and when"],
                ["bloodGroup", "Blood group", "For example: O+"],
                ["emergencyContactName", "Emergency contact name", "Who to call first in an emergency"],
                ["emergencyContactPhone", "Emergency contact phone", ""],
                ["emergencyContactRelationship", "Emergency contact relationship", "For example: mother"],
                ["doctorNotes", "Doctor's notes", "Notes from the child's doctor, if any"],
              ] as const
            ).map(([key, label, hint]) => (
              <div key={key} className="flex flex-col gap-1">
                <Label htmlFor={`health-${key}`}>{label}</Label>
                <Input
                  id={`health-${key}`}
                  placeholder={hint || undefined}
                  value={health[key]}
                  onChange={(e) => setHealth({ ...health, [key]: e.target.value })}
                />
              </div>
            ))}
            <div className="flex flex-col gap-1">
              <Label htmlFor="health-consent">Guardian agreed to the school keeping this health information?</Label>
              <select
                id="health-consent"
                value={health.consentStatus}
                onChange={(e) => setHealth({ ...health, consentStatus: e.target.value })}
                className="h-10 rounded-md border border-input bg-background px-3 text-sm"
              >
                <option value="NOT_ASKED">Not asked yet</option>
                <option value="GIVEN">Yes, guardian agreed</option>
                <option value="DECLINED">No, guardian did not agree</option>
              </select>
            </div>
          </div>
        </section>
      )}

      {duplicateWarning && (
        <section
          role="alertdialog"
          aria-label="Possible duplicate student"
          className="flex flex-col gap-3 rounded-md border border-amber-300 bg-amber-50 p-4 text-amber-950 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100"
        >
          <div className="flex flex-col gap-1">
            <h2 className="font-medium">This student may already be on the roll</h2>
            <p className="text-sm">
              {duplicateWarning.candidates.length === 1
                ? "A student with the same name and date of birth already exists. Nothing was added yet."
                : `${duplicateWarning.candidates.length} students with the same name and date of birth already exist. Nothing was added yet.`}
            </p>
          </div>
          <ul className="flex flex-col gap-2">
            {duplicateWarning.candidates.map((c) => (
              <li
                key={c.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-200 bg-background px-3 py-2 text-sm text-foreground dark:border-amber-900"
              >
                <span>
                  <span className="font-medium">
                    {[c.firstName, c.middleName, c.lastName].filter(Boolean).join(" ")}
                  </span>{" "}
                  · {c.admissionNumber} · {c.dateOfBirth ? `born ${c.dateOfBirth.slice(0, 10)}` : "date of birth unknown"} ·{" "}
                  {c.status.charAt(0) + c.status.slice(1).toLowerCase()}
                </span>
                <Link
                  href={`/students/${c.id}`}
                  className="font-medium text-primary underline-offset-2 hover:underline"
                >
                  Open existing
                </Link>
              </li>
            ))}
          </ul>
          <p className="text-sm">
            If this is the same child, open their record instead of adding them again.
            If it is a different child with the same name and date of birth, create anyway.
          </p>
          <div className="flex gap-2">
            <Button type="button" variant="outline" onClick={() => setDuplicateWarning(null)} disabled={confirmingDuplicate}>
              Keep editing
            </Button>
            <Button type="button" onClick={createAnyway} disabled={confirmingDuplicate}>
              {confirmingDuplicate && <Loader2 className="h-4 w-4 animate-spin" />}
              Create anyway
            </Button>
          </div>
        </section>
      )}

      <div className="flex gap-2">
        <Button
          type="button"
          variant="outline"
          onClick={() => router.back()}
          disabled={form.formState.isSubmitting}
        >
          Cancel
        </Button>
        <Button type="submit" disabled={form.formState.isSubmitting}>
          {form.formState.isSubmitting && (
            <Loader2 className="h-4 w-4 animate-spin" />
          )}
          {form.formState.isSubmitting
            ? "Saving…"
            : existing
              ? "Save changes"
              : "Create student"}
        </Button>
      </div>
    </form>
  );
}
