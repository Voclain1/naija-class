"use client";

import { useParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import {
  ADMISSION_DOCUMENT_LABEL,
  ADMISSION_STANDARD_DOCUMENTS,
  ADMISSION_STANDARD_SLOT,
  type AdmissionDocumentSlot,
  type AdmissionFieldMode,
  type PublicAdmissionFormDto,
  type SubmitAdmissionInput,
  type SubmitAdmissionResultDto,
  LEGAL_URLS,
} from "@school-kit/types";

import { PageHeader, PageSkeleton } from "@school-kit/ui";
import { filterClassLevels, parseApplyDraft, serializeApplyDraft, validateApplyForm, type ApplyErrors } from "../../../lib/apply-form";

// Phase 9 / CP7.1 — a school's PUBLIC admission form (docs/modules/
// phase-9.md §16, §16.8). Open by default; each school shapes its own fields,
// documents and questions. Outside the portal's session middleware on purpose.
//
// It calls the API DIRECTLY from the browser, as the result checker does, so
// the per-address limits key on each family rather than on this server. The
// whole application — answers and files — goes in ONE request, so nothing is
// left half-sent. Tomorrow the same page is the main page of the school's own
// address (§16.8).

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000/api/v1";
const FIELD = "min-h-11 w-full rounded-md border bg-background px-3 text-base text-foreground";
const AREA = "min-h-20 w-full rounded-md border bg-background p-3 text-base text-foreground";
const LABEL = "flex flex-col gap-1 text-sm";
const DRAFT_KEY = (slug: string) => `schoolkit-apply-draft:${slug}`;

/** Short names for the error-summary anchor links. */
const FIELD_LABELS: Record<string, string> = {
  classLevelId: "Class applying for",
  childFirstName: "Child's first name",
  childMiddleName: "Child's middle name",
  childLastName: "Child's surname",
  dateOfBirth: "Date of birth",
  gender: "Gender",
  previousSchool: "Previous school",
  previousClass: "Previous class",
  religion: "Religion",
  stateOfOrigin: "State of origin",
  medicalNeeds: "Medical needs or allergies",
  guardianFirstName: "Your first name",
  guardianLastName: "Your surname",
  guardianPhone: "Your phone",
  guardianEmail: "Your email",
  homeAddress: "Home address",
  secondFirstName: "Second guardian's first name",
  secondLastName: "Second guardian's surname",
  secondPhone: "Second guardian's phone",
  secondEmail: "Second guardian's email",
  consent: "Consent",
};

const RELATIONSHIPS = [
  ["MOTHER", "Mother"],
  ["FATHER", "Father"],
  ["GUARDIAN", "Guardian"],
  ["AUNT", "Aunt"],
  ["UNCLE", "Uncle"],
  ["GRANDPARENT", "Grandparent"],
  ["SIBLING", "Brother or sister"],
  ["OTHER", "Other"],
] as const;

/** The form field each upload slot is sent as (the API's own names). */
const UPLOAD_FIELD: Record<AdmissionDocumentSlot, string> = {
  PHOTO: "photo",
  BIRTH_CERTIFICATE: "birthCertificate",
  LAST_REPORT: "lastReport",
  CUSTOM_1: "custom1",
  CUSTOM_2: "custom2",
  CUSTOM_3: "custom3",
};

type State = { kind: "loading" } | { kind: "missing" } | { kind: "error" } | { kind: "ready"; form: PublicAdmissionFormDto };

export default function ApplyPage() {
  const params = useParams<{ slug: string }>();
  const [state, setState] = useState<State>({ kind: "loading" });
  const [done, setDone] = useState<SubmitAdmissionResultDto | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    // A slow connection must end in a retry, not a skeleton forever.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    void (async () => {
      try {
        const res = await fetch(`${API_BASE}/apply/${encodeURIComponent(params.slug)}`, { signal: controller.signal });
        if (res.status === 404) return void (!cancelled && setState({ kind: "missing" }));
        if (!res.ok) return void (!cancelled && setState({ kind: "error" }));
        const form = (await res.json()) as PublicAdmissionFormDto;
        if (!cancelled) setState({ kind: "ready", form });
      } catch {
        if (!cancelled) setState({ kind: "error" });
      } finally {
        clearTimeout(timer);
      }
    })();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [params.slug, reloadKey]);

  const form = state.kind === "ready" ? state.form : null;

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-2xl flex-col gap-6 px-4 py-10">
      <div className="flex items-center gap-3">
        {form?.logoUrl && (
          // eslint-disable-next-line @next/next/no-img-element -- a short-lived signed link, not a static asset
          <img src={form.logoUrl} alt="" className="h-12 w-12 rounded object-contain" />
        )}
        <PageHeader title={form ? `Apply to ${form.schoolName}` : "Apply for admission"} subtitle={done ? undefined : "It takes a few minutes. The school replies by email."} />
      </div>

      {state.kind === "loading" && (
        <div aria-live="polite" aria-busy="true">
          <p className="sr-only">Loading the application form…</p>
          <PageSkeleton rows={3} />
        </div>
      )}
      {state.kind === "missing" && (
        <div className="flex flex-col gap-3 rounded-lg bg-muted p-4 text-sm">
          <p>There is no school at this address. Check the link you were given, or ask the school for its correct application link.</p>
          <button type="button" onClick={() => { setState({ kind: "loading" }); setReloadKey((k) => k + 1); }} className="min-h-11 self-start rounded-md border bg-background px-4 font-medium">
            Try again
          </button>
        </div>
      )}
      {state.kind === "error" && (
        <div role="alert" className="flex flex-col gap-3 rounded-lg bg-red-50 p-4 text-sm text-red-900 dark:bg-red-950/40 dark:text-red-100">
          <p>We couldn&apos;t load the form. Check your connection, then try again — nothing you typed elsewhere is affected.</p>
          <button type="button" onClick={() => { setState({ kind: "loading" }); setReloadKey((k) => k + 1); }} className="min-h-11 self-start rounded-md border bg-background px-4 font-medium text-foreground">
            Try again
          </button>
        </div>
      )}
      {form && !form.enabled && (
        <p className="rounded-lg bg-muted p-4 text-sm">
          {form.schoolName} is not taking applications online right now. Please contact the school office and ask when applications open, or how to apply in person.
        </p>
      )}
      {form && form.enabled && form.classLevels.length === 0 && (
        <p className="rounded-lg bg-muted p-4 text-sm">
          No class is open for application at {form.schoolName} right now. Please contact the school office and ask when a place opens.
        </p>
      )}
      {done && (
        <section className="flex flex-col gap-2 rounded-lg bg-emerald-50 p-5 dark:bg-emerald-950/40">
          <h2 className="text-lg font-semibold">Application sent</h2>
          <p className="text-sm">
            Your reference is <strong>{done.reference}</strong>. We have emailed you a copy, with a private link to see where the application stands.
          </p>
        </section>
      )}
      {form && form.enabled && form.classLevels.length > 0 && !done && <ApplicationForm slug={params.slug} form={form} onDone={setDone} />}
    </main>
  );
}

function ApplicationForm({ slug, form, onDone }: { slug: string; form: PublicAdmissionFormDto; onDone: (r: SubmitAdmissionResultDto) => void }) {
  const f = form.form.fields;
  const [values, setValues] = useState<Record<string, string>>({ relationship: "MOTHER", gender: "", classLevelId: "" });
  const [second, setSecond] = useState<Record<string, string>>({ relationship: "FATHER" });
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [files, setFiles] = useState<Partial<Record<AdmissionDocumentSlot, File>>>({});
  const [consent, setConsent] = useState(false);
  const [website, setWebsite] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<ApplyErrors>({});
  const [classSearch, setClassSearch] = useState("");
  const [draftReady, setDraftReady] = useState(false);
  const [draftRestored, setDraftRestored] = useState(false);
  const [draftSaved, setDraftSaved] = useState(false);
  const submitting = useRef(false);

  const clearFieldError = (id: string) =>
    setFieldErrors((prev) => {
      if (!prev[id]) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
    clearFieldError(k);
    setValues({ ...values, [k]: e.target.value });
  };

  // Autosave answers in this tab only (sessionStorage): a refresh or an
  // accidental tap away must not lose a long form. Documents and consent
  // are never saved, and the draft is cleared once the application sends.
  useEffect(() => {
    try {
      const draft = parseApplyDraft(window.sessionStorage.getItem(DRAFT_KEY(slug)));
      if (draft) {
        setValues((prev) => ({ ...prev, ...draft.values }));
        setSecond((prev) => ({ ...prev, ...draft.second }));
        setAnswers(draft.answers);
        setDraftRestored(true);
      }
    } catch {
      // Storage unavailable (private mode): the form still works.
    }
    setDraftReady(true);
    // Restore once, on mount.
  }, [slug]);

  useEffect(() => {
    if (!draftReady) return;
    const timer = setTimeout(() => {
      try {
        window.sessionStorage.setItem(DRAFT_KEY(slug), serializeApplyDraft({ values, second, answers }));
        setDraftSaved(true);
      } catch {
        setDraftSaved(false);
      }
    }, 500);
    return () => clearTimeout(timer);
  }, [draftReady, slug, values, second, answers]);

  function clearDraft() {
    try {
      window.sessionStorage.removeItem(DRAFT_KEY(slug));
    } catch {
      // Nothing to clear.
    }
    setValues({ relationship: "MOTHER", gender: "", classLevelId: "" });
    setSecond({ relationship: "FATHER" });
    setAnswers({});
    setFiles({});
    setConsent(false);
    setFieldErrors({});
    setError(null);
    setDraftRestored(false);
    setDraftSaved(false);
  }
  const v = (k: string) => (values[k] ?? "").trim() || undefined;

  const documents: { slot: AdmissionDocumentSlot; label: string; mode: AdmissionFieldMode }[] = [
    ...ADMISSION_STANDARD_DOCUMENTS.map((d) => ({ slot: ADMISSION_STANDARD_SLOT[d], label: ADMISSION_DOCUMENT_LABEL[d], mode: form.form.documents[d] })),
    ...form.form.documents.custom.map((c, i) => ({ slot: `CUSTOM_${i + 1}` as AdmissionDocumentSlot, label: c.label, mode: c.mode })),
  ].filter((d) => d.mode !== "OFF");

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    // A double tap must not send the application twice.
    if (busy || submitting.current) return;
    const errors = validateApplyForm({
      values,
      second,
      answers,
      form: form.form,
      documents: documents.map((d) => ({ ...d, file: files[d.slot] })),
      consent,
    });
    setFieldErrors(errors);
    const firstInvalid = Object.keys(errors)[0];
    if (firstInvalid) {
      setError(null);
      document.getElementById(firstInvalid)?.focus();
      document.getElementById(firstInvalid)?.scrollIntoView({ block: "center", behavior: "smooth" });
      return;
    }
    const body: SubmitAdmissionInput = {
      classLevelId: values.classLevelId ?? "",
      child: {
        firstName: values.childFirstName?.trim() ?? "",
        middleName: f.middleName !== "OFF" ? v("childMiddleName") : undefined,
        lastName: values.childLastName?.trim() ?? "",
        dateOfBirth: values.dateOfBirth ?? "",
        gender: (values.gender || "OTHER") as SubmitAdmissionInput["child"]["gender"],
      },
      guardian: {
        firstName: values.guardianFirstName?.trim() ?? "",
        lastName: values.guardianLastName?.trim() ?? "",
        relationship: values.relationship as SubmitAdmissionInput["guardian"]["relationship"],
        phone: values.guardianPhone?.trim() ?? "",
        email: values.guardianEmail?.trim() ?? "",
      },
      ...(f.secondGuardian !== "OFF" && (second.firstName?.trim() || f.secondGuardian === "REQUIRED")
        ? {
            secondGuardian: {
              firstName: second.firstName?.trim() ?? "",
              lastName: second.lastName?.trim() ?? "",
              relationship: second.relationship as SubmitAdmissionInput["guardian"]["relationship"],
              phone: second.phone?.trim() ?? "",
              email: second.email?.trim() || undefined,
            },
          }
        : {}),
      previousSchool: v("previousSchool"),
      previousClass: v("previousClass"),
      homeAddress: v("homeAddress"),
      religion: v("religion"),
      stateOfOrigin: v("stateOfOrigin"),
      medicalNeeds: v("medicalNeeds"),
      answers,
      consent: true,
      website,
    };
    const data = new FormData();
    data.append("data", JSON.stringify(body));
    for (const d of documents) {
      const file = files[d.slot];
      if (file) data.append(UPLOAD_FIELD[d.slot], file);
    }
    submitting.current = true;
    setBusy(true);
    setError(null);
    try {
      const controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), 60_000);
      let res: Response;
      try {
        res = await fetch(`${API_BASE}/apply/${encodeURIComponent(slug)}`, { method: "POST", body: data, signal: controller.signal });
      } finally {
        window.clearTimeout(timeout);
      }
      const json: unknown = await res.json().catch(() => null);
      if (res.ok) {
        try {
          window.sessionStorage.removeItem(DRAFT_KEY(slug));
        } catch {
          // Already sent; a leftover draft in this tab is cleared on close.
        }
        return onDone(json as SubmitAdmissionResultDto);
      }
      if (res.status === 429) return setError("Too many applications from this connection. Please try again in an hour.");
      const err = (json as { error?: { message?: string } } | null)?.error;
      setError(err?.message ?? "That didn't work. Check the details and try again.");
    } catch (e) {
      setError(
        e instanceof DOMException && e.name === "AbortError"
          ? "Sending is taking too long. Your answers are still here — check your connection and send again. If the school later confirms receipt, do not send twice."
          : "We couldn't reach SchoolKit. Check your connection and try again.",
      );
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  const optional = (mode: AdmissionFieldMode) => (mode === "OPTIONAL" ? " (optional)" : "");

  return (
    <form onSubmit={(e) => void submit(e)} aria-label="Application form" aria-busy={busy} className="flex flex-col gap-6" noValidate>
      {form.intro && <p className="whitespace-pre-line rounded-lg bg-muted p-4 text-sm">{form.intro}</p>}
      <p className="text-sm text-muted-foreground">
        Fields marked <span aria-hidden="true">*</span> must be filled in.
        {draftRestored && " We restored the answers you started in this tab."}
        {draftSaved && !draftRestored && " Your answers save automatically in this tab."} Documents and consent are not saved.
      </p>
      {(draftRestored || draftSaved) && (
        <button type="button" onClick={clearDraft} disabled={busy} className="min-h-11 self-start rounded-md border px-4 text-sm font-medium disabled:opacity-50">
          Clear saved answers and start again
        </button>
      )}
      {Object.keys(fieldErrors).length > 0 && (
        <div role="alert" className="rounded-lg bg-red-50 p-4 text-sm text-red-900 dark:bg-red-950/40 dark:text-red-100">
          <p className="font-medium">Please fix {Object.keys(fieldErrors).length === 1 ? "this" : `these ${Object.keys(fieldErrors).length} things`} before sending:</p>
          <ul className="mt-2 list-disc pl-5 [&>li]:min-h-11">
            {Object.entries(fieldErrors).map(([id, message]) => (
              <li key={id}>
                <a
                  href={`#${id}`}
                  className="flex min-h-11 items-center underline"
                  onClick={(e) => {
                    e.preventDefault();
                    document.getElementById(id)?.focus();
                    document.getElementById(id)?.scrollIntoView({ block: "center", behavior: "smooth" });
                  }}
                >
                  {FIELD_LABELS[id] ?? message}
                </a>
              </li>
            ))}
          </ul>
        </div>
      )}

      <fieldset disabled={busy} className="flex min-w-0 flex-col gap-4 rounded-lg border bg-card p-5 disabled:opacity-70">
        <legend className="px-1 text-base font-semibold">The child</legend>
        {form.classLevels.length > 8 && (
          <label className={LABEL}>
            Search classes
            <input
              id="classSearch"
              type="search"
              className={FIELD}
              value={classSearch}
              onChange={(e) => setClassSearch(e.target.value)}
              placeholder="Type part of the class name"
              autoComplete="off"
            />
          </label>
        )}
        <label className={LABEL}>
          Class applying for *
          <select
            id="classLevelId"
            className={FIELD}
            value={values.classLevelId}
            onChange={set("classLevelId")}
            required
            aria-invalid={Boolean(fieldErrors.classLevelId)}
            aria-describedby={fieldErrors.classLevelId ? "classLevelId-error" : undefined}
          >
            <option value="">Choose…</option>
            {filterClassLevels(form.classLevels, classSearch, values.classLevelId ?? "").map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </select>
          {classSearch.trim() && filterClassLevels(form.classLevels, classSearch, values.classLevelId ?? "").length === 0 && (
            <span className="text-sm text-muted-foreground">No class matches that search. Clear the search to see every open class.</span>
          )}
          <FieldError id="classLevelId" errors={fieldErrors} />
        </label>
        <TextField id="childFirstName" label="First name *" required error={fieldErrors.childFirstName} value={values.childFirstName} onChange={set("childFirstName")} maxLength={60} />
        {f.middleName !== "OFF" && (
          <label className={LABEL}>
            Middle name{optional(f.middleName)}
            {f.middleName === "REQUIRED" ? " *" : ""}
            <input
              id="childMiddleName"
              className={FIELD}
              value={values.childMiddleName ?? ""}
              onChange={set("childMiddleName")}
              maxLength={60}
              autoComplete="off"
              aria-invalid={Boolean(fieldErrors.childMiddleName)}
              aria-describedby={fieldErrors.childMiddleName ? "childMiddleName-error" : undefined}
            />
            <FieldError id="childMiddleName" errors={fieldErrors} />
          </label>
        )}
        <TextField id="childLastName" label="Surname *" required error={fieldErrors.childLastName} value={values.childLastName} onChange={set("childLastName")} maxLength={60} />
        <label className={LABEL}>
          Date of birth *
          <input
            id="dateOfBirth"
            type="date"
            max={new Date().toISOString().slice(0, 10)}
            className={FIELD}
            value={values.dateOfBirth ?? ""}
            onChange={set("dateOfBirth")}
            aria-invalid={Boolean(fieldErrors.dateOfBirth)}
            aria-describedby={fieldErrors.dateOfBirth ? "dateOfBirth-error" : undefined}
          />
          <FieldError id="dateOfBirth" errors={fieldErrors} />
        </label>
        <label className={LABEL}>
          Gender *
          <select
            id="gender"
            className={FIELD}
            value={values.gender}
            onChange={set("gender")}
            aria-invalid={Boolean(fieldErrors.gender)}
            aria-describedby={fieldErrors.gender ? "gender-error" : undefined}
          >
            <option value="">Choose…</option>
            <option value="FEMALE">Girl</option>
            <option value="MALE">Boy</option>
          </select>
          <FieldError id="gender" errors={fieldErrors} />
        </label>
        {f.previousSchool !== "OFF" && (
          <TextField
            id="previousSchool"
            label={`Previous school${optional(f.previousSchool)}${f.previousSchool === "REQUIRED" ? " *" : ""}`}
            required={f.previousSchool === "REQUIRED"}
            error={fieldErrors.previousSchool}
            value={values.previousSchool}
            onChange={set("previousSchool")}
          />
        )}
        {f.previousClass !== "OFF" && (
          <TextField
            id="previousClass"
            label={`Previous class${optional(f.previousClass)}${f.previousClass === "REQUIRED" ? " *" : ""}`}
            required={f.previousClass === "REQUIRED"}
            error={fieldErrors.previousClass}
            value={values.previousClass}
            onChange={set("previousClass")}
          />
        )}
        {f.religion !== "OFF" && (
          <TextField
            id="religion"
            label={`Religion${optional(f.religion)}${f.religion === "REQUIRED" ? " *" : ""}`}
            required={f.religion === "REQUIRED"}
            error={fieldErrors.religion}
            value={values.religion}
            onChange={set("religion")}
          />
        )}
        {f.stateOfOrigin !== "OFF" && (
          <TextField
            id="stateOfOrigin"
            label={`State of origin${optional(f.stateOfOrigin)}${f.stateOfOrigin === "REQUIRED" ? " *" : ""}`}
            required={f.stateOfOrigin === "REQUIRED"}
            error={fieldErrors.stateOfOrigin}
            value={values.stateOfOrigin}
            onChange={set("stateOfOrigin")}
          />
        )}
        {f.medicalNeeds !== "OFF" && (
          <label className={LABEL}>
            Medical needs or allergies{optional(f.medicalNeeds)}
            {f.medicalNeeds === "REQUIRED" ? " *" : ""}
            <textarea
              id="medicalNeeds"
              className={AREA}
              value={values.medicalNeeds ?? ""}
              onChange={set("medicalNeeds")}
              maxLength={1000}
              aria-invalid={Boolean(fieldErrors.medicalNeeds)}
              aria-describedby={fieldErrors.medicalNeeds ? "medicalNeeds-error" : undefined}
            />
            <FieldError id="medicalNeeds" errors={fieldErrors} />
          </label>
        )}
      </fieldset>

      <fieldset disabled={busy} className="flex min-w-0 flex-col gap-4 rounded-lg border bg-card p-5 disabled:opacity-70">
        <legend className="px-1 text-base font-semibold">You, the parent or guardian</legend>
        <TextField id="guardianFirstName" label="First name *" required error={fieldErrors.guardianFirstName} value={values.guardianFirstName} onChange={set("guardianFirstName")} autoComplete="given-name" />
        <TextField id="guardianLastName" label="Surname *" required error={fieldErrors.guardianLastName} value={values.guardianLastName} onChange={set("guardianLastName")} autoComplete="family-name" />
        <label className={LABEL}>
          Relationship to the child *
          <select id="relationship" className={FIELD} value={values.relationship} onChange={set("relationship")}>
            {RELATIONSHIPS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <TextField id="guardianPhone" label="Phone *" required error={fieldErrors.guardianPhone} type="tel" inputMode="tel" value={values.guardianPhone} onChange={set("guardianPhone")} autoComplete="tel" />
        <TextField
          id="guardianEmail"
          label="Email (the school replies here) *"
          required
          error={fieldErrors.guardianEmail}
          type="email"
          inputMode="email"
          value={values.guardianEmail}
          onChange={set("guardianEmail")}
          autoComplete="email"
        />
        {f.homeAddress !== "OFF" && (
          <TextField
            id="homeAddress"
            label={`Home address${optional(f.homeAddress)}${f.homeAddress === "REQUIRED" ? " *" : ""}`}
            required={f.homeAddress === "REQUIRED"}
            error={fieldErrors.homeAddress}
            value={values.homeAddress}
            onChange={set("homeAddress")}
            autoComplete="street-address"
          />
        )}
      </fieldset>

      {f.secondGuardian !== "OFF" && (
        <fieldset disabled={busy} className="flex min-w-0 flex-col gap-4 rounded-lg border bg-card p-5 disabled:opacity-70">
          <legend className="px-1 text-base font-semibold">A second parent or guardian{optional(f.secondGuardian)}</legend>
          <p className="text-sm text-muted-foreground">
            {f.secondGuardian === "REQUIRED" ? "This school asks for a second guardian." : "Optional — but if you start, please finish, or clear the section."}
          </p>
          <TextField
            id="secondFirstName"
            label="First name"
            error={fieldErrors.secondFirstName}
            value={second.firstName}
            onChange={(e) => {
              clearFieldError("secondFirstName");
              setSecond({ ...second, firstName: e.target.value });
            }}
          />
          <TextField
            id="secondLastName"
            label="Surname"
            error={fieldErrors.secondLastName}
            value={second.lastName}
            onChange={(e) => {
              clearFieldError("secondLastName");
              setSecond({ ...second, lastName: e.target.value });
            }}
          />
          <label className={LABEL}>
            Relationship to the child
            <select id="secondRelationship" className={FIELD} value={second.relationship} onChange={(e) => setSecond({ ...second, relationship: e.target.value })}>
              {RELATIONSHIPS.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <TextField
            id="secondPhone"
            label="Phone"
            error={fieldErrors.secondPhone}
            type="tel"
            inputMode="tel"
            value={second.phone}
            onChange={(e) => {
              clearFieldError("secondPhone");
              setSecond({ ...second, phone: e.target.value });
            }}
          />
          <TextField
            id="secondEmail"
            label="Email (optional)"
            error={fieldErrors.secondEmail}
            type="email"
            inputMode="email"
            value={second.email}
            onChange={(e) => {
              clearFieldError("secondEmail");
              setSecond({ ...second, email: e.target.value });
            }}
          />
        </fieldset>
      )}

      {form.form.questions.length > 0 && (
        <fieldset disabled={busy} className="flex min-w-0 flex-col gap-4 rounded-lg border bg-card p-5 disabled:opacity-70">
          <legend className="px-1 text-base font-semibold">A few questions from the school</legend>
          {form.form.questions.map((q) => {
            const label = `${q.label}${q.required ? " *" : " (optional)"}`;
            const value = answers[q.id] ?? "";
            const setAnswer = (a: string) => {
              clearFieldError(`question-${q.id}`);
              setAnswers({ ...answers, [q.id]: a });
            };
            if (q.kind === "LONG") {
              return (
                <label key={q.id} className={LABEL}>
                  {label}
                  <textarea
                    id={`question-${q.id}`}
                    className={AREA}
                    value={value}
                    maxLength={1000}
                    onChange={(e) => setAnswer(e.target.value)}
                    aria-invalid={Boolean(fieldErrors[`question-${q.id}`])}
                    aria-describedby={fieldErrors[`question-${q.id}`] ? `question-${q.id}-error` : undefined}
                  />
                  <FieldError id={`question-${q.id}`} errors={fieldErrors} />
                </label>
              );
            }
            if (q.kind === "YES_NO" || q.kind === "CHOICE") {
              const options = q.kind === "YES_NO" ? ["Yes", "No"] : q.options;
              return (
                <label key={q.id} className={LABEL}>
                  {label}
                  <select
                    id={`question-${q.id}`}
                    className={FIELD}
                    value={value}
                    onChange={(e) => setAnswer(e.target.value)}
                    aria-invalid={Boolean(fieldErrors[`question-${q.id}`])}
                    aria-describedby={fieldErrors[`question-${q.id}`] ? `question-${q.id}-error` : undefined}
                  >
                    <option value="">Choose…</option>
                    {options.map((o) => (
                      <option key={o} value={o}>
                        {o}
                      </option>
                    ))}
                  </select>
                  <FieldError id={`question-${q.id}`} errors={fieldErrors} />
                </label>
              );
            }
            return (
              <TextField key={q.id} id={`question-${q.id}`} label={label} required={q.required} error={fieldErrors[`question-${q.id}`]} value={value} onChange={(e) => setAnswer(e.target.value)} maxLength={200} />
            );
          })}
        </fieldset>
      )}

      {documents.length > 0 && (
        <fieldset disabled={busy} className="flex min-w-0 flex-col gap-4 rounded-lg border bg-card p-5 disabled:opacity-70">
          <legend className="px-1 text-base font-semibold">Documents</legend>
          <p className="text-sm text-muted-foreground">A photo (JPG, PNG or WebP) or a PDF, up to 10 MB each.</p>
          {documents.map((d) => (
            <label key={d.slot} className={LABEL}>
              {d.label}
              {d.mode === "OPTIONAL" ? " (optional)" : " *"}
              <input
                id={`document-${d.slot}`}
                type="file"
                accept="image/jpeg,image/png,image/webp,application/pdf"
                className="min-h-11 w-full min-w-0 max-w-full text-sm"
                aria-invalid={Boolean(fieldErrors[`document-${d.slot}`])}
                aria-describedby={fieldErrors[`document-${d.slot}`] ? `document-${d.slot}-error` : undefined}
                onChange={(e) => {
                  clearFieldError(`document-${d.slot}`);
                  setFiles({ ...files, [d.slot]: e.target.files?.[0] });
                }}
              />
              <FieldError id={`document-${d.slot}`} errors={fieldErrors} />
            </label>
          ))}
        </fieldset>
      )}

      {/* The honeypot: hidden from people and screen readers; only a bot fills it. */}
      <div aria-hidden="true" className="absolute -left-[9999px] h-px w-px overflow-hidden">
        <label>
          Website
          <input tabIndex={-1} autoComplete="off" value={website} onChange={(e) => setWebsite(e.target.value)} name="website" />
        </label>
      </div>

      <label className="flex min-h-11 items-start gap-2 rounded-lg bg-muted p-4 text-sm">
        <input
          id="consent"
          type="checkbox"
          className="mt-1 h-5 w-5 shrink-0"
          checked={consent}
          aria-invalid={Boolean(fieldErrors.consent)}
          aria-describedby={fieldErrors.consent ? "consent-error" : undefined}
          onChange={(e) => {
            clearFieldError("consent");
            setConsent(e.target.checked);
          }}
        />
        <span>
          {form.consentText} *
          <FieldError id="consent" errors={fieldErrors} />
        </span>
      </label>
      <p className="-mt-3 px-1 text-xs text-muted-foreground">
        The school keeps these details in SchoolKit. How they are protected:{" "}
        <a href={LEGAL_URLS.privacy} target="_blank" rel="noreferrer" className="inline-flex min-h-11 items-center px-1 underline">
          Privacy Policy
        </a>
        .
      </p>

      {error && (
        <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-900 dark:bg-red-950/40 dark:text-red-100">
          {error}
        </p>
      )}
      <button type="submit" disabled={busy} className="h-11 rounded-md bg-primary px-4 text-base font-medium text-primary-foreground disabled:opacity-50">
        {busy ? "Sending… please keep this page open" : "Send application"}
      </button>
    </form>
  );
}

function FieldError({ id, errors }: { id: string; errors: ApplyErrors }) {
  if (!errors[id]) return null;
  return (
    <span id={`${id}-error`} role="alert" className="block text-sm font-medium text-destructive">
      {errors[id]}
    </span>
  );
}

function TextField(props: {
  id: string;
  label: string;
  value: string | undefined;
  onChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  type?: string;
  autoComplete?: string;
  maxLength?: number;
  required?: boolean;
  error?: string | undefined;
  inputMode?: React.HTMLAttributes<HTMLInputElement>["inputMode"];
}) {
  return (
    <label className={LABEL}>
      {props.label}
      <input
        id={props.id}
        type={props.type ?? "text"}
        className={FIELD}
        value={props.value ?? ""}
        onChange={props.onChange}
        autoComplete={props.autoComplete ?? "off"}
        maxLength={props.maxLength ?? 200}
        required={props.required}
        inputMode={props.inputMode}
        aria-invalid={Boolean(props.error)}
        aria-describedby={props.error ? `${props.id}-error` : undefined}
      />
      {props.error && (
        <span id={`${props.id}-error`} role="alert" className="text-sm font-medium text-destructive">
          {props.error}
        </span>
      )}
    </label>
  );
}
