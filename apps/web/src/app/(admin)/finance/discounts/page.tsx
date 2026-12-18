"use client";

import { useEffect, useReducer, useState } from "react";

import type {
  AcademicYearDto,
  DiscountRuleDto,
  FeeCategoryDto,
  FeeItemDto,
  SiblingStudentDto,
  StudentDto,
  TermDto,
} from "@school-kit/types";

import { Badge } from "@/components/ui/badge";
import { InlineAlert } from "@/components/shared/inline-alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { listAcademicYears, listTerms } from "@/lib/academic-years/academic-years-api";
import { listFeeCategories, listFeeItems } from "@/lib/finance/fee-catalog-api";
import { formatKobo } from "@/lib/finance/format";
import { financeErrorMessage, logFinanceError } from "@/lib/finance/error-copy";
import {
  createDiscountRule,
  createSiblingDiscountRules,
  deactivateDiscountRule,
  listDiscountRules,
  listSiblings,
} from "@/lib/finance/discount-rules-api";
import {
  buildDeactivateConfirmation,
  canDeactivateDiscount,
  deactivateReducer,
  initialDeactivateState,
  shouldSendDeactivateRequest,
  toDeactivateTarget,
} from "@/lib/finance/discount-deactivate";
import { useAuth } from "@/lib/auth/use-auth";
import { listStudents } from "@/lib/students/students-api";

type TargetType = "feeItem" | "feeCategory";
type DiscountType = "PERCENTAGE" | "FIXED_AMOUNT" | "FULL_WAIVER";
type Duration = "TERM" | "SESSION" | "LIFETIME";

interface FormState {
  name: string;
  discountType: DiscountType;
  valuePercent: string; // UI input; converted to basis points on submit
  valueNaira: string;   // UI input; converted to kobo on submit
  targetType: TargetType;
  feeItemId: string;
  feeCategoryId: string;
  duration: Duration;
  yearId: string;       // for SESSION: submitted as academicYearId; for TERM: filters the term picker
  termId: string;       // submitted when duration = TERM
}

const EMPTY_FORM: FormState = {
  name: "",
  discountType: "FULL_WAIVER",
  valuePercent: "",
  valueNaira: "",
  targetType: "feeItem",
  feeItemId: "",
  feeCategoryId: "",
  duration: "LIFETIME",
  yearId: "",
  termId: "",
};

const SELECT_CLASSES =
  "w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-50";

export default function DiscountsPage() {
  // Reference data (loaded on mount)
  const [students, setStudents] = useState<StudentDto[]>([]);
  const [feeItems, setFeeItems] = useState<FeeItemDto[]>([]);
  const [feeCategories, setFeeCategories] = useState<FeeCategoryDto[]>([]);
  const [years, setYears] = useState<AcademicYearDto[]>([]);
  // Terms loaded when a year is selected in the form (TERM duration only)
  const [terms, setTerms] = useState<TermDto[]>([]);

  // Per-student rules view
  const [selectedStudentId, setSelectedStudentId] = useState("");
  const [rules, setRules] = useState<DiscountRuleDto[]>([]);
  const [loadingRules, setLoadingRules] = useState(false);
  const [referenceError, setReferenceError] = useState<string | null>(null);
  const [rulesError, setRulesError] = useState<string | null>(null);

  // Deactivation confirmation (F-01-style gate — see lib/finance/discount-deactivate.ts)
  // Gate the row action on the grant the endpoint requires (closed the
  // deferred.md entry on 2026-10-05) — not on a 403 after the click.
  const { permissions } = useAuth();
  const [deactivate, dispatchDeactivate] = useReducer(
    deactivateReducer,
    initialDeactivateState,
  );

  // Assign discount modal
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  // Sibling discount (#634): preview who shares a guardian with the chosen
  // student, then optionally give each of them the same rule in one save.
  const [siblings, setSiblings] = useState<SiblingStudentDto[]>([]);
  const [applyToSiblings, setApplyToSiblings] = useState(false);
  const [includeAnchor, setIncludeAnchor] = useState(true);
  const [siblingResult, setSiblingResult] = useState<string | null>(null);

  useEffect(() => {
    setSiblings([]);
    setApplyToSiblings(false);
    setSiblingResult(null);
    if (!selectedStudentId) return;
    let live = true;
    listSiblings(selectedStudentId)
      .then((rows) => live && setSiblings(rows))
      .catch((e) => logFinanceError("listSiblings", e));
    return () => {
      live = false;
    };
  }, [selectedStudentId]);

  // Load reference data on mount. Each call is independent so a failure in
  // one (e.g. empty school, permission gap) doesn't silently blank the others.
  useEffect(() => {
    listStudents({ limit: 200 }) // schema max is 200
      .then((r) => setStudents(r.data))
      .catch((e) => {
        logFinanceError("listDiscountStudents", e);
        setReferenceError(financeErrorMessage(e));
      });
    // includeInactive: true — a discount can target a deactivated fee item or
    // category (the rule is still valid for existing invoices). Filtering to
    // active-only would hide legitimate targets.
    listFeeItems({ includeInactive: true })
      .then(setFeeItems)
      .catch((e) => {
        logFinanceError("listDiscountFeeItems", e);
        setReferenceError(financeErrorMessage(e));
      });
    listFeeCategories({ includeInactive: true })
      .then(setFeeCategories)
      .catch((e) => {
        logFinanceError("listDiscountFeeCategories", e);
        setReferenceError(financeErrorMessage(e));
      });
    listAcademicYears()
      .then(setYears)
      .catch((e) => {
        logFinanceError("listDiscountAcademicYears", e);
        setReferenceError(financeErrorMessage(e));
      });
  }, []);

  // Load terms when yearId changes (TERM duration)
  useEffect(() => {
    if (!form.yearId) {
      setTerms([]);
      return;
    }
    listTerms(form.yearId)
      .then(setTerms)
      .catch((e) => {
        logFinanceError("listDiscountTerms", e);
        setReferenceError(financeErrorMessage(e));
      });
  }, [form.yearId]);

  // Load rules for the selected student
  useEffect(() => {
    if (!selectedStudentId) {
      setRules([]);
      return;
    }
    setLoadingRules(true);
    setRulesError(null);
    listDiscountRules({ studentId: selectedStudentId, includeInactive: true })
      .then(setRules)
      .catch((e) => {
        logFinanceError("listDiscountRules", e);
        setRulesError(financeErrorMessage(e));
      })
      .finally(() => setLoadingRules(false));
  }, [selectedStudentId]);

  function patch(update: Partial<FormState>) {
    setForm((f) => ({ ...f, ...update }));
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedStudentId) return;
    setSubmitting(true);
    setFormError(null);

    try {
      // Compute the numeric value based on discount type.
      const value =
        form.discountType === "PERCENTAGE"
          ? Math.round(parseFloat(form.valuePercent) * 100)  // % → basis points
          : form.discountType === "FIXED_AMOUNT"
          ? Math.round(parseFloat(form.valueNaira) * 100)    // ₦ → kobo
          : undefined;                                         // FULL_WAIVER: no value

      const input = {
        studentId: selectedStudentId,
        name: form.name.trim(),
        feeItemId:
          form.targetType === "feeItem" && form.feeItemId
            ? form.feeItemId
            : undefined,
        feeCategoryId:
          form.targetType === "feeCategory" && form.feeCategoryId
            ? form.feeCategoryId
            : undefined,
        duration: form.duration,
        termId:
          form.duration === "TERM" && form.termId ? form.termId : undefined,
        academicYearId:
          form.duration === "SESSION" && form.yearId ? form.yearId : undefined,
        discountType: form.discountType,
        value,
      };

      if (applyToSiblings && siblings.length > 0) {
        const result = await createSiblingDiscountRules({ ...input, includeAnchor });
        // Refresh the anchor's own list only if the anchor received a rule.
        const mine = result.created.filter((rule) => rule.studentId === selectedStudentId);
        if (mine.length > 0) setRules((r) => [...mine, ...r]);
        const skippedNames = result.skipped.map((s) => s.studentName).join(", ");
        setSiblingResult(
          `Discount added for ${result.created.length} ${result.created.length === 1 ? "child" : "children"}.` +
            (result.skipped.length > 0
              ? ` Skipped ${skippedNames} — already has this discount.`
              : ""),
        );
      } else {
        const rule = await createDiscountRule(input);
        setRules((r) => [rule, ...r]);
        setSiblingResult(null);
      }
      setShowForm(false);
      setForm(EMPTY_FORM);
      setApplyToSiblings(false);
    } catch (err) {
      logFinanceError("createDiscountRule", err);
      setFormError(financeErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }

  // Only ever called from the confirmation dialog's confirm button. The
  // reducer refuses `submit` from `idle`, so the row button cannot reach the
  // request even if someone re-wires it later.
  async function handleConfirmDeactivate() {
    const next = deactivateReducer(deactivate, { type: "submit" });
    if (!shouldSendDeactivateRequest(next)) return;
    const target = next.target;
    if (!target) return;
    dispatchDeactivate({ type: "submit" });
    try {
      await deactivateDiscountRule(target.id);
      setRules((r) => r.map((rule) => (rule.id === target.id ? { ...rule, active: false } : rule)));
      dispatchDeactivate({ type: "success" });
    } catch (e) {
      logFinanceError("deactivateDiscountRule", e);
      // Stays in the dialog with the reason — the row is left showing what the
      // server still has, never an optimistic "Inactive".
      dispatchDeactivate({ type: "error", message: financeErrorMessage(e) });
    }
  }

  function formatValue(rule: DiscountRuleDto): string {
    if (rule.discountType === "FULL_WAIVER") return "Full waiver";
    if (rule.discountType === "PERCENTAGE") {
      return `${((rule.value ?? 0) / 100).toFixed(2)}%`;
    }
    return formatKobo(rule.value ?? 0);
  }

  function scopeLabel(rule: DiscountRuleDto): string {
    if (rule.feeItemId) {
      const item = feeItems.find((i) => i.id === rule.feeItemId);
      return `Item: ${item?.name ?? rule.feeItemId}`;
    }
    const cat = feeCategories.find((c) => c.id === rule.feeCategoryId);
    return `Category: ${cat?.name ?? rule.feeCategoryId}`;
  }

  function durationLabel(rule: DiscountRuleDto): string {
    if (rule.duration === "LIFETIME") return "Lifetime";
    if (rule.duration === "SESSION") {
      const yr = years.find((y) => y.id === rule.academicYearId);
      return `Session — ${yr?.label ?? "unknown year"}`;
    }
    // TERM: resolve from the currently-loaded terms (may be empty if form was reset)
    const term = terms.find((t) => t.id === rule.termId);
    return `Term — ${term?.name ?? rule.termId ?? "unknown"}`;
  }

  const selectedStudent = students.find((s) => s.id === selectedStudentId);

  return (
    <div className="max-w-5xl space-y-6 p-6">
      <h1 className="finance-page-heading font-serif text-2xl font-medium tracking-tight text-foreground">Discount rules</h1>
      <p className="text-sm text-muted-foreground">
        Manually assign fee discounts to individual students. Each rule targets
        one fee item or one fee category for a specified duration.
      </p>

      {referenceError && (
        <InlineAlert title="Could not load discount setup information" action={{ label: "Retry", onClick: () => window.location.reload() }}>
          {referenceError}
        </InlineAlert>
      )}

      {rulesError && (
        <InlineAlert title="Could not load discount rules" action={{ label: "Retry", onClick: () => window.location.reload() }}>
          {rulesError}
        </InlineAlert>
      )}

      {/* Student picker */}
      <div className="flex items-end gap-3">
        <div className="w-80">
          <label htmlFor="disc-student" className="mb-1 block text-sm font-medium text-foreground">Student</label>
          <select id="disc-student" className={SELECT_CLASSES} value={selectedStudentId} onChange={(e) => setSelectedStudentId(e.target.value)}>
            <option value="">— choose a student —</option>
            {students.map((s) => (
              <option key={s.id} value={s.id}>
                {s.lastName}, {s.firstName} ({s.admissionNumber})
              </option>
            ))}
          </select>
        </div>
        {selectedStudentId && (
          <Button
            onClick={() => {
              setForm(EMPTY_FORM);
              setFormError(null);
              setShowForm(true);
            }}
          >
            Assign discount
          </Button>
        )}
      </div>

      {/* Rules table */}
      {selectedStudentId && (
        <div className="rounded-lg border">
          <Table stackOnMobile>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Type</TableHead>
                <TableHead>Value</TableHead>
                <TableHead>Scope</TableHead>
                <TableHead>Duration</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="w-20" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {loadingRules && (
                <TableRow>
                  <TableCell colSpan={7} className="py-6 text-center text-muted-foreground">
                    Loading…
                  </TableCell>
                </TableRow>
              )}
              {!loadingRules && !rulesError && rules.length === 0 && (
                <TableRow>
                  <TableCell colSpan={7} className="py-6 text-center text-muted-foreground">
                    No discount rules assigned to this student.
                  </TableCell>
                </TableRow>
              )}
              {rules.map((rule) => (
                <TableRow key={rule.id}>
                  <TableCell>{rule.name}</TableCell>
                  <TableCell className="text-muted-foreground">
                    {rule.discountType === "PERCENTAGE"
                      ? "Percentage"
                      : rule.discountType === "FIXED_AMOUNT"
                      ? "Fixed amount"
                      : "Full waiver"}
                  </TableCell>
                  <TableCell className="font-mono tabular-nums">{formatValue(rule)}</TableCell>
                  <TableCell className="text-muted-foreground">{scopeLabel(rule)}</TableCell>
                  <TableCell className="text-muted-foreground">{durationLabel(rule)}</TableCell>
                  <TableCell>
                    <Badge variant={rule.active ? "success" : "muted"}>
                      {rule.active ? "Active" : "Inactive"}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    {canDeactivateDiscount(rule.active, permissions) && (
                      <button
                        type="button"
                        // Named for the rule it belongs to: several rules list
                        // together, and a bare "Deactivate" identified none of
                        // them to a screen reader.
                        aria-label={`Deactivate ${rule.name}`}
                        onClick={() =>
                          dispatchDeactivate({
                            type: "open",
                            target: toDeactivateTarget(rule, formatValue(rule), scopeLabel(rule)),
                          })
                        }
                        className="text-xs text-destructive hover:text-destructive/80"
                      >
                        Deactivate
                      </button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      {/* Assign discount modal */}
      {siblingResult && (
        <p className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-300" role="status">
          {siblingResult}
        </p>
      )}

      <Dialog open={showForm} onOpenChange={setShowForm}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              Assign discount —{" "}
              {selectedStudent
                ? `${selectedStudent.firstName} ${selectedStudent.lastName}`
                : "Student"}
            </DialogTitle>
          </DialogHeader>

          <form onSubmit={handleSubmit} className="space-y-4">
            {/* Name */}
            <div>
              <label htmlFor="disc-label-description" className="mb-1 block text-sm font-medium text-foreground">
                Label / description
              </label>
              <input id="disc-label-description"
                required
                className={SELECT_CLASSES}
                placeholder="e.g. Staff child reduction, Scholarship"
                value={form.name}
                onChange={(e) => patch({ name: e.target.value })}
              />
            </div>

            {/* Discount type */}
            <div>
              <span id="disc-type-label" className="mb-2 block text-sm font-medium text-foreground">
                Discount type
              </span>
              <div role="radiogroup" aria-labelledby="disc-type-label" className="flex gap-4">
                {(
                  [
                    ["PERCENTAGE", "Percentage"],
                    ["FIXED_AMOUNT", "Fixed amount"],
                    ["FULL_WAIVER", "Full waiver"],
                  ] as const
                ).map(([val, label]) => (
                  <label key={val} className="flex cursor-pointer items-center gap-1.5 text-sm text-foreground">
                    <input
                      type="radio"
                      name="discountType"
                      value={val}
                      checked={form.discountType === val}
                      onChange={() =>
                        patch({ discountType: val, valuePercent: "", valueNaira: "" })
                      }
                    />
                    {label}
                  </label>
                ))}
              </div>
            </div>

            {/* Value — conditional on discount type */}
            {form.discountType === "PERCENTAGE" && (
              <div>
                <label htmlFor="disc-discount" className="mb-1 block text-sm font-medium text-foreground">
                  Discount (%)
                </label>
                <div className="flex items-center gap-2">
                  <input id="disc-discount"
                    required
                    type="number"
                    min="0.01"
                    max="99.99"
                    step="0.01"
                    className={`w-28 ${SELECT_CLASSES}`}
                    placeholder="10"
                    value={form.valuePercent}
                    onChange={(e) => patch({ valuePercent: e.target.value })}
                  />
                  <span className="text-xs text-muted-foreground">
                    {form.valuePercent
                      ? `= ${Math.round(parseFloat(form.valuePercent) * 100)} basis points`
                      : "(max 99.99%)"}
                  </span>
                </div>
              </div>
            )}

            {form.discountType === "FIXED_AMOUNT" && (
              <div>
                <label htmlFor="disc-amount-naira" className="mb-1 block text-sm font-medium text-foreground">
                  Amount (₦)
                </label>
                <input id="disc-amount-naira"
                  required
                  type="number"
                  min="0.01"
                  step="0.01"
                  className={`w-44 ${SELECT_CLASSES}`}
                  placeholder="5000.00"
                  value={form.valueNaira}
                  onChange={(e) => patch({ valueNaira: e.target.value })}
                />
              </div>
            )}

            {/* Target: fee item or category */}
            <div>
              <span id="disc-applies-to-label" className="mb-2 block text-sm font-medium text-foreground">
                Applies to
              </span>
              <div role="radiogroup" aria-labelledby="disc-applies-to-label" className="mb-2 flex gap-4">
                <label className="flex cursor-pointer items-center gap-1.5 text-sm text-foreground">
                  <input
                    type="radio"
                    name="targetType"
                    value="feeItem"
                    checked={form.targetType === "feeItem"}
                    onChange={() =>
                      patch({ targetType: "feeItem", feeCategoryId: "" })
                    }
                  />
                  Specific fee item
                </label>
                <label className="flex cursor-pointer items-center gap-1.5 text-sm text-foreground">
                  <input
                    type="radio"
                    name="targetType"
                    value="feeCategory"
                    checked={form.targetType === "feeCategory"}
                    onChange={() =>
                      patch({ targetType: "feeCategory", feeItemId: "" })
                    }
                  />
                  Entire fee category
                </label>
              </div>

              {form.targetType === "feeItem" && (
                <select
                  required
                  className={SELECT_CLASSES}
                  value={form.feeItemId}
                  onChange={(e) => patch({ feeItemId: e.target.value })}
                >
                  <option value="">— select fee item —</option>
                  {feeItems.map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.name} ({formatKobo(i.amount)})
                    </option>
                  ))}
                </select>
              )}

              {form.targetType === "feeCategory" && (
                <select
                  required
                  className={SELECT_CLASSES}
                  value={form.feeCategoryId}
                  onChange={(e) => patch({ feeCategoryId: e.target.value })}
                >
                  <option value="">— select fee category —</option>
                  {feeCategories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              )}
            </div>

            {/* Duration */}
            <div>
              <span id="disc-duration-label" className="mb-2 block text-sm font-medium text-foreground">Duration</span>
              <div role="radiogroup" aria-labelledby="disc-duration-label" className="mb-2 flex gap-4">
                {(
                  [
                    ["TERM", "Single term"],
                    ["SESSION", "Full session"],
                    ["LIFETIME", "Lifetime"],
                  ] as const
                ).map(([val, label]) => (
                  <label key={val} className="flex cursor-pointer items-center gap-1.5 text-sm text-foreground">
                    <input
                      type="radio"
                      name="duration"
                      value={val}
                      checked={form.duration === val}
                      onChange={() =>
                        patch({ duration: val, yearId: "", termId: "" })
                      }
                    />
                    {label}
                  </label>
                ))}
              </div>

              {(form.duration === "TERM" || form.duration === "SESSION") && (
                <div className="space-y-2">
                  <select
                    required
                    className={SELECT_CLASSES}
                    value={form.yearId}
                    onChange={(e) =>
                      patch({ yearId: e.target.value, termId: "" })
                    }
                  >
                    <option value="">— select academic year —</option>
                    {years.map((y) => (
                      <option key={y.id} value={y.id}>
                        {y.label}
                      </option>
                    ))}
                  </select>

                  {form.duration === "TERM" && (
                    <select
                      required
                      disabled={!form.yearId}
                      className={SELECT_CLASSES}
                      value={form.termId}
                      onChange={(e) => patch({ termId: e.target.value })}
                    >
                      <option value="">
                        {form.yearId ? "— select term —" : "Select a year first"}
                      </option>
                      {terms.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              )}
            </div>

            {siblings.length > 0 && (
              <fieldset className="space-y-2 rounded-md border bg-muted/30 p-3">
                <legend className="px-1 text-sm font-medium">Sibling discount</legend>
                <p className="text-sm text-muted-foreground">
                  {siblings.map((s) => `${s.studentName} (${s.admissionNumber})`).join(", ")}{" "}
                  {siblings.length === 1 ? "shares" : "share"} a guardian with this student.
                </p>
                <label className="flex cursor-pointer items-start gap-2 text-sm text-foreground">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={applyToSiblings}
                    onChange={(e) => setApplyToSiblings(e.target.checked)}
                  />
                  <span>
                    Give the same discount to {siblings.length === 1 ? "this sibling" : "each sibling"} too.
                    Anyone who already has it is skipped, never doubled.
                  </span>
                </label>
                {applyToSiblings && (
                  <label className="flex cursor-pointer items-start gap-2 text-sm text-foreground">
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      checked={includeAnchor}
                      onChange={(e) => setIncludeAnchor(e.target.checked)}
                    />
                    <span>
                      Also give it to this student. Untick for the usual sibling shape,
                      where the first child pays in full.
                    </span>
                  </label>
                )}
              </fieldset>
            )}

            {formError && (
              <p className="text-sm text-destructive">{formError}</p>
            )}

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setShowForm(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={submitting}>
                {submitting ? "Saving…" : "Assign discount"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Deactivate confirmation — the F-01 gate for discount rules. */}
      <Dialog
        open={deactivate.phase !== "idle"}
        onOpenChange={(next) => {
          if (!next) dispatchDeactivate({ type: "dismiss" });
        }}
      >
        <DialogContent>
          {deactivate.target &&
            (() => {
              const copy = buildDeactivateConfirmation(
                deactivate.target,
                selectedStudent
                  ? `${selectedStudent.firstName} ${selectedStudent.lastName}`
                  : "this student",
              );
              return (
                <>
                  <DialogHeader>
                    <DialogTitle>{copy.title}</DialogTitle>
                  </DialogHeader>
                  <p className="text-sm font-medium text-foreground">{copy.subject}</p>
                  <p className="text-sm text-muted-foreground">{copy.consequence}</p>
                  {deactivate.error && (
                    <InlineAlert title="Could not deactivate this discount">
                      {deactivate.error}
                    </InlineAlert>
                  )}
                  <DialogFooter>
                    <Button
                      variant="outline"
                      disabled={deactivate.phase === "submitting"}
                      onClick={() => dispatchDeactivate({ type: "dismiss" })}
                    >
                      {copy.dismissLabel}
                    </Button>
                    <Button
                      variant="destructive"
                      disabled={deactivate.phase === "submitting"}
                      onClick={() => void handleConfirmDeactivate()}
                    >
                      {deactivate.phase === "submitting" ? "Deactivating…" : copy.confirmLabel}
                    </Button>
                  </DialogFooter>
                </>
              );
            })()}
        </DialogContent>
      </Dialog>
    </div>
  );
}
