"use client";

import { useRef, useState } from "react";
import { toast } from "sonner";
import {
  confirmReactivateSchema, confirmRoleChangeSchema, confirmSuspendSchema, revokeSessionsSchema,
  type StaffDetailDto, type StaffOperation, type StaffOperationPreviewDto, type StaffRoleCatalogueItemDto,
  type StaffRoleKey,
} from "@school-kit/types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { ApiError } from "@/lib/api-client";
import { confirmStaffOperation, getStaffRoles, previewStaffOperation, revokeStaffSessions } from "@/lib/staff/staff-management-api";
import { staffOutcomeWarnings } from "@/lib/staff/staff-outcome";

export type StaffAction = StaffOperation | "REVOKE_SESSIONS";

const actionLabels: Record<StaffAction, string> = {
  CHANGE_ROLES: "Change role",
  SUSPEND: "Suspend account",
  REACTIVATE: "Reactivate account",
  REVOKE_SESSIONS: "Sign out everywhere",
};

const messages: Record<StaffAction, string> = {
  CHANGE_ROLES: "Choose which access roles to add or remove. Review the effect before saving.",
  SUSPEND: "Suspension blocks sign-in and ends all sessions. The staff member keeps their roles and teaching responsibilities.",
  REACTIVATE: "Reactivation lets the staff member sign in again. They must start a new session.",
  REVOKE_SESSIONS: "End this staff member’s sessions on all devices. They can sign in again.",
};

export function StaffAccessActions({ staff, onUpdated, onAuthorityChanged }: {
  staff: StaffDetailDto;
  onUpdated: (staff: StaffDetailDto) => void;
  onAuthorityChanged: () => void;
}) {
  const [action, setAction] = useState<StaffAction | null>(null);
  const [catalogue, setCatalogue] = useState<StaffRoleCatalogueItemDto[]>([]);
  const [catalogueError, setCatalogueError] = useState<string>();
  const [loadingCatalogue, setLoadingCatalogue] = useState(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const capabilities = staff.capabilities;
  const controls = [
    ["CHANGE_ROLES", capabilities.changeRoles],
    ["SUSPEND", capabilities.suspend],
    ["REACTIVATE", capabilities.reactivate],
    ["REVOKE_SESSIONS", capabilities.revokeSessions],
  ] as const;

  async function loadCatalogue() {
    setCatalogueError(undefined);
    setLoadingCatalogue(true);
    try {
      setCatalogue((await getStaffRoles()).data);
    } catch (error) {
      setCatalogueError(error instanceof ApiError ? error.message : "Could not load roles.");
      if (error instanceof ApiError && error.status === 403) onAuthorityChanged();
    } finally {
      setLoadingCatalogue(false);
    }
  }

  return (
    <>
      <div className="flex flex-wrap gap-2">
        {controls.filter(([, capability]) => capability.allowed).map(([kind]) => (
          <Button key={kind} variant={kind === "CHANGE_ROLES" ? "default" : "outline"} onClick={(event) => {
            trigger.current = event.currentTarget;
            setAction(kind);
            if (kind === "CHANGE_ROLES") void loadCatalogue();
          }}>{actionLabels[kind]}</Button>
        ))}
        {!controls.some(([, capability]) => capability.allowed) && (
          <p className="text-sm text-muted-foreground">
            {capabilities.changeRoles.reasonCode === "PROTECTED_OWNER"
              ? "This owner account is protected."
              : capabilities.changeRoles.reasonCode === "SELF"
                ? "Manage your own access from your account settings."
                : "Account access changes are unavailable for this staff member."}
          </p>
        )}
      </div>
      {action && (
        <StaffOperationDialog
          staff={staff} action={action} catalogue={catalogue} loadingCatalogue={loadingCatalogue}
          catalogueError={catalogueError} onRetryCatalogue={loadCatalogue}
          onClose={() => setAction(null)} onRestoreFocus={() => {
            if (trigger.current?.isConnected) trigger.current.focus();
            else document.getElementById("staff-access-heading")?.focus();
          }}
          onUpdated={(next) => { setAction(null); onUpdated(next); }}
          onAuthorityChanged={onAuthorityChanged}
        />
      )}
    </>
  );
}

function StaffOperationDialog({
  staff, action, catalogue, loadingCatalogue, catalogueError, onRetryCatalogue,
  onClose, onRestoreFocus, onUpdated, onAuthorityChanged,
}: {
  staff: StaffDetailDto;
  action: StaffAction;
  catalogue: StaffRoleCatalogueItemDto[];
  loadingCatalogue: boolean;
  catalogueError?: string;
  onRetryCatalogue: () => Promise<void>;
  onClose: () => void;
  onRestoreFocus: () => void;
  onUpdated: (staff: StaffDetailDto) => void;
  onAuthorityChanged: () => void;
}) {
  const [added, setAdded] = useState<StaffRoleKey[]>([]);
  const [removed, setRemoved] = useState<StaffRoleKey[]>([]);
  const [preview, setPreview] = useState<StaffOperationPreviewDto>();
  const [release, setRelease] = useState(false);
  const [reason, setReason] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const confirmKey = useRef<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const requiresReason = action === "REVOKE_SESSIONS" || preview?.requiresReason;
  const accepted = new Set(staff.roles.map((role) => role.key));
  const addRoleKeys = added.filter((key) => !accepted.has(key));
  const removeRoleKeys = removed.filter((key) => accepted.has(key));
  const body = { addRoleKeys, removeRoleKeys, ...(release ? { responsibilityDecision: "RELEASE" as const } : {}) };
  const available = new Set(staff.capabilities.assignableRoleKeys);
  const roleName = (key: string) => catalogue.find((role) => role.key === key)?.name ?? staff.roles.find((role) => role.key === key)?.name ?? key;

  function selectRole(key: StaffRoleKey, checked: boolean) {
    if (accepted.has(key)) {
      setRemoved((values) => checked ? values.filter((value) => value !== key) : [...values, key]);
    } else {
      setAdded((values) => checked ? [...values, key] : values.filter((value) => value !== key));
    }
    setRelease(false);
    setNotice(undefined);
    setError(undefined);
    setPassword("");
  }

  function report(cause: unknown) {
    setError(cause instanceof ApiError ? cause.message : "The request could not be completed. Try again.");
    if (cause instanceof ApiError && cause.status === 403 && !cause.code.startsWith("REAUTHENTICATION_")) {
      onAuthorityChanged();
    }
  }

  async function loadPreview() {
    if (action === "REVOKE_SESSIONS") return;
    setPreview(undefined);
    confirmKey.current = null;
    setRetrying(false);
    setPassword("");
    setPreview(await previewStaffOperation(staff.id, action, action === "CHANGE_ROLES" ? body : {}));
  }

  async function run(work: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await work();
    } catch (cause) {
      report(cause);
    } finally {
      setBusy(false);
      pending.current = false;
    }
  }

  async function confirm() {
    if (action === "REVOKE_SESSIONS") {
      const request = revokeSessionsSchema.safeParse({ reason });
      if (!request.success) return setError(request.error.issues[0]?.message);
      const result = await revokeStaffSessions(staff.id, request.data);
      const warnings = staffOutcomeWarnings(result);
      if (warnings.length) toast.warning("Sign-out was recorded with a warning.", { description: warnings.join(" ") });
      else toast.success(`Signed out ${result.effects.sessionsEnded} session(s).`);
      onUpdated(result.staff);
      return;
    }
    if (!preview?.canConfirm) return;
    const proof = { previewToken: preview.previewToken, reason: reason.trim() || undefined };
    const request = action === "CHANGE_ROLES"
      ? confirmRoleChangeSchema.safeParse({ ...body, ...proof, currentPassword: password || undefined })
      : action === "SUSPEND"
        ? confirmSuspendSchema.safeParse({ ...proof, currentPassword: password })
        : confirmReactivateSchema.safeParse(proof);
    if (!request.success) return setError(request.error.issues[0]?.message);
    confirmKey.current ??= crypto.randomUUID();
    try {
      const result = await confirmStaffOperation(staff.id, action, request.data, confirmKey.current);
      const message = { CHANGE_ROLES: "Roles updated.", SUSPEND: "Account suspended.", REACTIVATE: "Account reactivated." }[action];
      const warnings = staffOutcomeWarnings(result);
      if (warnings.length) toast.warning(message, { description: warnings.join(" ") });
      else toast.success(message);
      onUpdated(result.staff);
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === "STALE_PREVIEW") {
        setNotice("The review changed. Review the updated impact before confirming.");
        await loadPreview();
        return;
      }
      // On an ambiguous failure, keep both the exact request and its key.
      if (!(cause instanceof ApiError) || cause.status === 0 || cause.status >= 500) {
        setRetrying(true);
      } else {
        confirmKey.current = null;
        setRetrying(false);
        setPassword("");
      }
      throw cause;
    }
  }

  const canReview = action !== "CHANGE_ROLES" || !!(addRoleKeys.length + removeRoleKeys.length);
  const canConfirm = action === "REVOKE_SESSIONS" || (preview?.canConfirm && !(preview.requiresReauthentication && !password));

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !pending.current) onClose(); }}>
      <DialogContent className="max-w-2xl" onCloseAutoFocus={(event) => {
        event.preventDefault();
        onRestoreFocus();
      }}>
        <DialogHeader>
          <DialogTitle>{actionLabels[action]}</DialogTitle>
          <DialogDescription>{staff.displayName}. {messages[action]}</DialogDescription>
        </DialogHeader>
        {action === "CHANGE_ROLES" && !preview && (
          <>
            <p className="text-sm">Current roles: {staff.roles.map((role) => role.name).join(", ") || "None"}</p>
            {loadingCatalogue && <p role="status">Loading available roles…</p>}
            {catalogueError && (
              <div><p role="alert">{catalogueError}</p><Button variant="outline" onClick={() => void onRetryCatalogue()}>Retry roles</Button></div>
            )}
            {catalogue.length > 0 && (
              <fieldset disabled={busy || retrying} className="grid gap-2 sm:grid-cols-2">
                <legend className="mb-2 text-sm font-medium">Roles after this change</legend>
                {catalogue.filter((role) => available.has(role.key) || accepted.has(role.key)).map((role) => {
                  const key = role.key as StaffRoleKey;
                  return (
                    <label key={key} className="flex min-h-10 items-center gap-2 rounded-md border px-3 text-sm">
                      <input type="checkbox" checked={accepted.has(key) ? !removed.includes(key) : added.includes(key)}
                        disabled={!available.has(key)} onChange={(event) => selectRole(key, event.target.checked)} />
                      {role.name}
                    </label>
                  );
                })}
              </fieldset>
            )}
          </>
        )}
        {notice && <p role="status" className="text-sm">{notice}</p>}
        {preview && (
          <div className="space-y-3 rounded-lg border p-3 text-sm [overflow-wrap:anywhere]">
            <h3 className="font-semibold">Review impact</h3>
            {action === "CHANGE_ROLES" && <p>Current roles: {preview.impact.rolesBefore.map(roleName).join(", ") || "None"}</p>}
            <p>Roles after: {preview.impact.rolesAfter.map(roleName).join(", ") || "None"}</p>
            {action === "CHANGE_ROLES" && (
              <>
                <p>Permissions gained: {preview.impact.permissionsGained.join(", ") || "None"}</p>
                <p>Permissions lost: {preview.impact.permissionsLost.join(", ") || "None"}</p>
              </>
            )}
            <p>Sessions to end: {preview.impact.sessionsToEnd}</p>
            <p>Class-teacher appointments: {preview.impact.classTeacherArms.map((arm) => arm.armName).join(", ") || "None"}</p>
            <p>Active teaching assignments: {preview.impact.activeTeachingAssignmentCount}</p>
            {preview.blockers.map((blocker) => <p key={blocker.code} role="alert">{blocker.message}</p>)}
            {preview.requiredDecisions.map((decision) => <p key={decision.key}>{decision.message}</p>)}
            {preview.requiredDecisions.some((decision) => decision.key === "responsibilityDecision" && decision.options.includes("RELEASE")) && (
              <label className="flex min-h-10 items-center gap-2">
                <input type="checkbox" disabled={busy} checked={release} onChange={(event) => setRelease(event.target.checked)} />
                Release teaching responsibilities
              </label>
            )}
            {release && preview.canConfirm && <p>Decision: Release teaching responsibilities.</p>}
          </div>
        )}
        {requiresReason && (
          <label className="grid gap-1 text-sm">Reason
            <textarea className="rounded-md border bg-background p-2" rows={2} value={reason} maxLength={500} disabled={busy || retrying} onChange={(event) => setReason(event.target.value)} />
          </label>
        )}
        {preview?.requiresReauthentication && (
          <label className="grid gap-1 text-sm">Your current password
            <Input type="password" autoComplete="current-password" value={password} disabled={busy || retrying} onChange={(event) => setPassword(event.target.value)} />
          </label>
        )}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <DialogFooter className="gap-2 sm:space-x-0">
          <Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
          {action === "CHANGE_ROLES" && preview && !retrying && (
            <Button variant="outline" disabled={busy} onClick={() => {
              setPreview(undefined);
              setRelease(false);
              setPassword("");
              setError(undefined);
              setNotice(undefined);
              onAuthorityChanged();
            }}>Edit role selection</Button>
          )}
          {action !== "REVOKE_SESSIONS" && !preview?.canConfirm && (
            <Button disabled={busy || !canReview || (!!preview && !release)} onClick={() => void run(loadPreview)}>
              {busy ? "Reviewing…" : preview ? "Review with release" : "Review impact"}
            </Button>
          )}
          {canConfirm && (
            <Button variant={action === "SUSPEND" || action === "REVOKE_SESSIONS" ? "destructive" : "default"}
              disabled={busy || (!!requiresReason && reason.trim().length < 3)} onClick={() => void run(confirm)}>
              {busy ? "Confirming…" : retrying ? "Retry confirmation" : action === "CHANGE_ROLES" ? "Confirm role change" : actionLabels[action]}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
