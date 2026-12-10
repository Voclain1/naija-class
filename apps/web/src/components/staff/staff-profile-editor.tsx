"use client";

import { useRef, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { EMPLOYMENT_TYPES, updateStaffSchema, type EmploymentType, type StaffDetailDto, type UpdateStaffInput } from "@school-kit/types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { ApiError } from "@/lib/api-client";
import { updateManagedStaff } from "@/lib/staff/staff-management-api";
import { staffOutcomeWarnings } from "@/lib/staff/staff-outcome";

export const employmentLabels: Record<EmploymentType, string> = {
  FULL_TIME: "Full time", PART_TIME: "Part time", CONTRACT: "Contract", VOLUNTEER: "Volunteer",
};

export function StaffProfileEditor({ staff, onUpdated, onAuthorityChanged }: {
  staff: StaffDetailDto;
  onUpdated: (staff: StaffDetailDto) => void;
  onAuthorityChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [dirty, setDirty] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const initial = {
    firstName: staff.firstName, middleName: staff.middleName ?? "", lastName: staff.lastName,
    phone: staff.phone ?? "", jobTitle: staff.jobTitle ?? "", department: staff.department ?? "",
    employmentType: staff.employment.type ?? "", employmentStartDate: staff.employment.startDate ?? "",
  };
  const inputs = [
    ["firstName", "First name", 60], ["middleName", "Middle name", 60], ["lastName", "Last name", 60],
    ["phone", "Phone", 16], ["jobTitle", "Job title", 80], ["department", "Department", 80],
    ["employmentStartDate", "Employment start date", undefined],
  ] as const;

  function changeOpen(next: boolean) {
    if (pending.current || (!next && dirty && !window.confirm("Discard unsaved staff details?"))) return;
    setOpen(next);
    setDirty(false);
    setErrors({});
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;
    const values = new FormData(event.currentTarget);
    const fields = Object.keys(initial) as (keyof typeof initial)[];
    const patch: UpdateStaffInput = {};
    for (const field of fields) {
      const value = String(values.get(field) ?? "").trim();
      if (value === initial[field]) continue;
      if (field === "firstName" || field === "lastName") patch[field] = value;
      else if (field === "employmentType") patch[field] = value as EmploymentType || null;
      else patch[field] = value || null;
    }
    if (!Object.keys(patch).length) {
      setOpen(false);
      setDirty(false);
      return;
    }
    const parsed = updateStaffSchema.safeParse(patch);
    if (!parsed.success) {
      setErrors(Object.fromEntries(parsed.error.issues.map((issue) => [issue.path.join(".") || "form", issue.message])));
      return;
    }
    pending.current = true;
    setBusy(true);
    setErrors({});
    try {
      const result = await updateManagedStaff(staff.id, parsed.data);
      setOpen(false);
      setDirty(false);
      onUpdated(result.staff);
      const warnings = staffOutcomeWarnings(result);
      if (warnings.length) toast.warning("Staff details updated.", { description: warnings.join(" ") });
      else toast.success("Staff details updated.");
    } catch (cause) {
      if (cause instanceof ApiError) {
        setErrors({ [cause.code === "PHONE_TAKEN" ? "phone" : "form"]: cause.message });
        if (cause.status === 403) onAuthorityChanged();
      } else setErrors({ form: "Could not save staff details." });
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild><Button variant="outline">Edit staff details</Button></DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Edit staff details</DialogTitle>
          <DialogDescription>{staff.displayName}</DialogDescription>
        </DialogHeader>
        <form noValidate onSubmit={(event) => void submit(event)} onChange={() => setDirty(true)} className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            {inputs.map(([field, label, maxLength]) => (
              <div key={field} className="space-y-1">
                <label className="block text-sm font-medium" htmlFor={`managed-${field}`}>{label}</label>
                <Input id={`managed-${field}`} name={field} type={field === "employmentStartDate" ? "date" : field === "phone" ? "tel" : "text"}
                  maxLength={maxLength} defaultValue={initial[field]} disabled={busy}
                  aria-invalid={!!errors[field]} aria-describedby={errors[field] ? `managed-${field}-error` : undefined} />
                {errors[field] && <p id={`managed-${field}-error`} className="text-sm text-destructive">{errors[field]}</p>}
              </div>
            ))}
            <label className="grid min-w-0 gap-1 text-sm font-medium">Employment type
              <select name="employmentType" defaultValue={initial.employmentType} disabled={busy}
                className="h-10 min-w-0 rounded-md border bg-background px-3">
                <option value="">Select type</option>
                {EMPLOYMENT_TYPES.map((value) => <option key={value} value={value}>{employmentLabels[value]}</option>)}
              </select>
            </label>
          </div>
          {errors.form && <p role="alert" className="text-sm text-destructive">{errors.form}</p>}
          <DialogFooter className="gap-2 sm:space-x-0">
            <Button variant="outline" type="button" onClick={() => changeOpen(false)} disabled={busy}>Cancel</Button>
            <Button type="submit" disabled={busy || !dirty}>{busy ? "Saving…" : "Save staff details"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
