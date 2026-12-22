"use client";

import {
  Ban,
  Check,
  Copy,
  FileSpreadsheet,
  Loader2,
  PlusCircle,
  RefreshCw,
  Search,
  Send,
  Star,
  StarOff,
  Unlink,
  UserPlus,
  X,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import {
  RELATIONSHIP_VALUES,
  type CreateAndLinkGuardianInput,
  type GuardianDto,
  type RelationshipDto,
  type StudentGuardianRefDto,
} from "@school-kit/types";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiError } from "@/lib/api-client";
import { useAuth } from "@/lib/auth/use-auth";
import {
  createAndLinkGuardian,
  inviteGuardian,
  resendGuardianInvite,
  revokeGuardianInvite,
  sendGuardianPasswordReset,
  linkExistingGuardian,
  listGuardians,
  unlinkStudentGuardian,
  updateStudentGuardianLink,
} from "@/lib/guardians/guardians-api";
import { cn } from "@/lib/utils";
import { hasPermission } from "@/lib/auth/has-permission";

interface Props {
  studentId: string;
  guardians: StudentGuardianRefDto[];
  onGuardiansChanged: (next: StudentGuardianRefDto[]) => void;
}

const RELATIONSHIP_LABELS: Record<RelationshipDto, string> = {
  FATHER: "Father",
  MOTHER: "Mother",
  GUARDIAN: "Guardian",
  UNCLE: "Uncle",
  AUNT: "Aunt",
  GRANDPARENT: "Grandparent",
  SIBLING: "Sibling",
  OTHER: "Other",
};

// Guardians-tab landing — list + add. Slice 5 cp2.
//
// Admin UI: phones shown in full (NOT redacted — admins need to call
// guardians). The redactor (packages/types/src/redact.ts) still
// masks phones in logs/Sentry; this is the only authorised view path.
export function GuardiansTab({
  studentId,
  guardians,
  onGuardiansChanged,
}: Props) {
  const [showAdd, setShowAdd] = useState(false);

  const guardiansSorted = [...guardians].sort((a, b) => {
    if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
    return `${a.lastName}${a.firstName}`.localeCompare(
      `${b.lastName}${b.firstName}`,
    );
  });

  return (
    <div className="flex flex-col gap-4">
      {guardiansSorted.length === 0 ? (
        <div className="flex flex-col items-center gap-1 rounded-md border border-dashed bg-muted/30 p-8 text-center">
          <p className="text-sm font-medium">No guardians yet</p>
          <p className="text-sm text-muted-foreground">
            Add the parent or guardian responsible for this student.
          </p>
        </div>
      ) : (
        <ul className="flex flex-col gap-2">
          {guardiansSorted.map((g) => (
            <GuardianRow
              key={g.linkId}
              guardian={g}
              guardians={guardians}
              onGuardiansChanged={onGuardiansChanged}
            />
          ))}
        </ul>
      )}

      {showAdd ? (
        <AddGuardianPanel
          studentId={studentId}
          existingLinkedIds={guardians.map((g) => g.id)}
          onCancel={() => setShowAdd(false)}
          onLinked={(refs) => {
            onGuardiansChanged(refs);
            setShowAdd(false);
          }}
          currentGuardians={guardians}
        />
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="button"
            variant="outline"
            onClick={() => setShowAdd(true)}
            className="w-fit"
          >
            <PlusCircle className="mr-1 h-4 w-4" />
            Add guardian
          </Button>
          {/*
            Slice 8 cp2 discoverability CTA — drops admins onto the
            guardian bulk-import wizard from the place they spend most
            of their guardian time (the student-detail Guardians tab).
            Keeps the inline Add Guardian flow as the canonical "this
            one student" entry; the link is for the case where the
            admin realises they have a whole spreadsheet of parents.
          */}
          <Link
            href="/guardians/import"
            className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
          >
            <FileSpreadsheet className="h-4 w-4" />
            Bulk import guardians from CSV →
          </Link>
        </div>
      )}
    </div>
  );
}

// -------------------------------------------------------------------------
// GuardianRow — primary star toggle, canPickup toggle, unlink button.
// All mutations are optimistic and roll back on error.
// -------------------------------------------------------------------------

interface GuardianRowProps {
  guardian: StudentGuardianRefDto;
  guardians: StudentGuardianRefDto[];
  onGuardiansChanged: (next: StudentGuardianRefDto[]) => void;
}

function GuardianRow({
  guardian,
  guardians,
  onGuardiansChanged,
}: GuardianRowProps) {
  const { permissions } = useAuth();
  const canInvite = hasPermission(permissions, "guardian.invite");

  const [busy, setBusy] = useState<
    null | "primary" | "pickup" | "unlink" | "invite"
  >(null);
  const [confirmUnlink, setConfirmUnlink] = useState(false);

  // Reactive-only invite status (see docs/journal — Phase 4 slice 2
  // follow-up plan-first, option B): we don't proactively know whether a
  // guardian already has a pending invitation, only after the server tells
  // us via INVITATION_ALREADY_PENDING. "invited" covers the just-sent case
  // this session, when the one-time accept link is still visible below.
  // Seeded from the server's portalStatus (2026-09-16) rather than always
  // starting "idle": a pending invitation is a fact the row already knows, so
  // the tab no longer has to send a doomed invite to discover it.
  const [inviteStatus, setInviteStatus] = useState<"idle" | "pending" | "invited">(
    guardian.portalStatus === "INVITED" ? "pending" : "idle",
  );
  const [acceptUrl, setAcceptUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const onPromote = useCallback(async () => {
    if (guardian.isPrimary || busy) return;
    setBusy("primary");
    // Optimistic: this row becomes primary, all others on the same student
    // demoted. Matches the server's auto-demote inside the same transaction
    // (apps/api/src/modules/guardians/guardians.service.ts demoteOtherPrimaries).
    const previous = guardians;
    const optimistic = guardians.map((g) => ({
      ...g,
      isPrimary: g.linkId === guardian.linkId,
    }));
    onGuardiansChanged(optimistic);
    try {
      await updateStudentGuardianLink(guardian.linkId, { isPrimary: true });
      toast.success(
        `${guardian.firstName} ${guardian.lastName} is now primary.`,
      );
    } catch (e) {
      onGuardiansChanged(previous);
      toast.error(
        e instanceof ApiError ? e.message : "Could not promote guardian.",
      );
    } finally {
      setBusy(null);
    }
  }, [busy, guardian, guardians, onGuardiansChanged]);

  const onTogglePickup = useCallback(async () => {
    if (busy) return;
    const next = !guardian.canPickup;
    setBusy("pickup");
    const previous = guardians;
    const optimistic = guardians.map((g) =>
      g.linkId === guardian.linkId ? { ...g, canPickup: next } : g,
    );
    onGuardiansChanged(optimistic);
    try {
      await updateStudentGuardianLink(guardian.linkId, { canPickup: next });
    } catch (e) {
      onGuardiansChanged(previous);
      toast.error(
        e instanceof ApiError
          ? e.message
          : "Could not update pickup permission.",
      );
    } finally {
      setBusy(null);
    }
  }, [busy, guardian, guardians, onGuardiansChanged]);

  const onUnlink = useCallback(async () => {
    if (busy) return;
    setBusy("unlink");
    const previous = guardians;
    const optimistic = guardians.filter((g) => g.linkId !== guardian.linkId);
    onGuardiansChanged(optimistic);
    try {
      await unlinkStudentGuardian(guardian.linkId);
      toast.success(
        `${guardian.firstName} ${guardian.lastName} unlinked from this student.`,
      );
    } catch (e) {
      onGuardiansChanged(previous);
      toast.error(
        e instanceof ApiError ? e.message : "Could not unlink guardian.",
      );
    } finally {
      setBusy(null);
      setConfirmUnlink(false);
    }
  }, [busy, guardian, guardians, onGuardiansChanged]);

  const onInvite = useCallback(async () => {
    if (busy || !guardian.email) return;
    setBusy("invite");
    try {
      const res = await inviteGuardian(guardian.id);
      setAcceptUrl(res.acceptUrl);
      setInviteStatus("invited");
      toast.success(
        `Invitation sent to ${guardian.firstName} ${guardian.lastName}.`,
      );
    } catch (e) {
      if (e instanceof ApiError && e.code === "INVITATION_ALREADY_PENDING") {
        setInviteStatus("pending");
        toast.error(
          "This guardian already has an outstanding portal invitation.",
        );
      } else if (e instanceof ApiError && e.code === "GUARDIAN_HAS_NO_EMAIL") {
        // Shouldn't happen — the button is disabled whenever email is
        // missing — but the server is the source of truth if the guardian's
        // email was removed elsewhere between render and click.
        toast.error(
          "This guardian has no email on file. Add one before sending a portal invitation.",
        );
      } else {
        toast.error(
          e instanceof ApiError ? e.message : "Could not send the invitation.",
        );
      }
    } finally {
      setBusy(null);
    }
  }, [busy, guardian]);

  const onResendInvite = useCallback(async () => {
    if (busy || !guardian.email) return;
    setBusy("invite");
    try {
      const res = await resendGuardianInvite(guardian.id);
      setAcceptUrl(res.acceptUrl);
      setInviteStatus("invited");
      toast.success(
        res.replaced
          ? `New invitation sent to ${guardian.firstName}. The previous link no longer works.`
          : `Invitation sent to ${guardian.firstName}.`,
      );
    } catch (e) {
      toast.error(
        e instanceof ApiError && e.code === "GUARDIAN_ALREADY_ACTIVE"
          ? "This guardian already has portal access. They can reset their own password from the portal sign-in page."
          : e instanceof ApiError
            ? e.message
            : "Could not resend the invitation.",
      );
    } finally {
      setBusy(null);
    }
  }, [busy, guardian]);

  const onRevokeInvite = useCallback(async () => {
    if (busy) return;
    setBusy("invite");
    try {
      await revokeGuardianInvite(guardian.id);
      setAcceptUrl(null);
      setInviteStatus("idle");
      toast.success(
        `Invitation cancelled. The link sent to ${guardian.firstName} no longer works.`,
      );
    } catch (e) {
      toast.error(
        e instanceof ApiError && e.code === "NO_PENDING_INVITATION"
          ? "There is no pending invitation to cancel."
          : e instanceof ApiError
            ? e.message
            : "Could not cancel the invitation.",
      );
    } finally {
      setBusy(null);
    }
  }, [busy, guardian]);

  const onCopyInviteLink = useCallback(async () => {
    if (!acceptUrl) return;
    try {
      await navigator.clipboard.writeText(acceptUrl);
      setCopied(true);
    } catch {
      // Clipboard API unavailable (insecure context / permissions) — the
      // link is still visible in the input for manual selection.
      setCopied(false);
    }
  }, [acceptUrl]);

  return (
    <li className="flex flex-col gap-3 rounded-md border bg-card p-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">
              {guardian.firstName} {guardian.lastName}
            </span>
            <span className="text-xs text-muted-foreground">
              {RELATIONSHIP_LABELS[guardian.relationship as RelationshipDto] ??
                guardian.relationship}
            </span>
            {guardian.isPrimary && (
              <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-900">
                <Star className="h-3 w-3 fill-current" />
                Primary
              </span>
            )}
          </div>
          <span className="font-mono text-sm text-muted-foreground">
            {guardian.phone}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onPromote}
            disabled={guardian.isPrimary || busy !== null}
            title={guardian.isPrimary ? "Already primary" : "Make primary"}
          >
            {busy === "primary" ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : guardian.isPrimary ? (
              <Star className="h-4 w-4 fill-current text-amber-500" />
            ) : (
              <StarOff className="h-4 w-4" />
            )}
            {guardian.isPrimary ? "Primary" : "Make primary"}
          </Button>

          <label className="inline-flex cursor-pointer items-center gap-2 rounded-md border border-input px-3 py-1.5 text-sm">
            <input
              type="checkbox"
              checked={guardian.canPickup}
              onChange={onTogglePickup}
              disabled={busy !== null}
              className="h-4 w-4 cursor-pointer"
            />
            Can pick up
            {busy === "pickup" && (
              <Loader2 className="h-3 w-3 animate-spin text-muted-foreground" />
            )}
          </label>

          {/* No invite while the school has switched access off — the API
              refuses it (GUARDIAN_PORTAL_DISABLED), so the button could only
              fail. The switch itself lives on the Guardians roster. */}
          {canInvite &&
            guardian.portalStatus !== "DEACTIVATED" &&
            guardian.portalStatus !== "ACTIVE" &&
            (() => {
              const noEmail = !guardian.email;
              const disabled =
                noEmail || inviteStatus !== "idle" || busy !== null;
              const label =
                inviteStatus === "invited"
                  ? "Invitation sent"
                  : inviteStatus === "pending"
                    ? "Invitation pending"
                    : "Invite to portal";
              const title = noEmail
                ? "Add an email to this guardian to invite them to the parent portal."
                : inviteStatus === "pending"
                  ? "This guardian already has an outstanding portal invitation."
                  : inviteStatus === "invited"
                    ? "Invitation sent — the accept link is shown below."
                    : "Send a parent-portal invitation to this guardian's email.";
              return (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={onInvite}
                  disabled={disabled}
                  title={title}
                >
                  {busy === "invite" ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : inviteStatus === "invited" ? (
                    <Check className="h-4 w-4" />
                  ) : (
                    <Send className="h-4 w-4" />
                  )}
                  {label}
                </Button>
              );
            })()}

          {/* Resend / Cancel (2026-09-16). A pending invitation used to be a
              dead end: the link is shown once and never stored, the TTL is 7
              days, and a second invite is refused — so "the parent never got
              it" meant waiting a week. Resend rotates the token (killing the
              old link); Cancel kills it outright, for a wrong address. */}
          {/* Only while an invitation is LIVE. With nothing outstanding (never
              invited, cancelled, or expired) "Invite to portal" already does
              exactly what a resend would, and showing both was two buttons for
              one action. */}
          {canInvite &&
            guardian.email &&
            guardian.portalStatus !== "ACTIVE" &&
            (inviteStatus === "pending" || inviteStatus === "invited") && (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onResendInvite}
                disabled={busy !== null}
                title="Send a fresh invitation. Any link already sent stops working."
              >
                {busy === "invite" ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <RefreshCw className="h-4 w-4" />
                )}
                Resend invite
              </Button>

              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onRevokeInvite}
                disabled={busy !== null}
                className="text-rose-700 hover:bg-rose-50"
                title="Cancel the pending invitation. The link already sent stops working."
              >
                <Ban className="mr-1 h-4 w-4" />
                Cancel invite
              </Button>
            </>
          )}

          {/* An expired invitation was previously indistinguishable from "never
              invited". Say so, since "the parent didn't act within 7 days" is
              the thing an admin needs to know before sending another. */}
          {canInvite && guardian.portalStatus === "EXPIRED" && inviteStatus === "idle" && (
            <span className="text-xs text-amber-700">Last invitation expired unused</span>
          )}
          {guardian.portalStatus === "DEACTIVATED" && (
            <span className="text-xs text-amber-700">
              Portal access switched off — turn it back on from Guardians
            </span>
          )}
          {guardian.portalStatus === "ACTIVE" && (
            <span className="inline-flex items-center gap-1 text-xs text-emerald-700">
              <Check className="h-3 w-3" />
              Portal access active
            </span>
          )}
          {canInvite && guardian.portalStatus === "ACTIVE" && guardian.email && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy !== null}
              title="Email this parent a link to choose a new password. The link goes only to their inbox and expires in 1 hour."
              onClick={async () => {
                setBusy("invite");
                try {
                  await sendGuardianPasswordReset(guardian.id);
                  toast.success(`Password reset email sent to ${guardian.firstName}. The link expires in 1 hour.`);
                } catch (e) {
                  toast.error(e instanceof ApiError ? e.message : "Could not send the password reset email.");
                } finally {
                  setBusy(null);
                }
              }}
            >
              {busy === "invite" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
              Send password reset
            </Button>
          )}

          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setConfirmUnlink(true)}
            disabled={busy !== null}
            className="text-rose-700 hover:bg-rose-50"
          >
            <Unlink className="mr-1 h-4 w-4" />
            Unlink
          </Button>
        </div>
      </div>

      {inviteStatus === "invited" && acceptUrl && (
        <div className="flex flex-col gap-2 rounded-md border bg-muted/30 p-3">
          <Label htmlFor={`invite-url-${guardian.linkId}`} className="text-xs">
            Portal invite link for {guardian.firstName} {guardian.lastName}
          </Label>
          <div className="flex gap-2">
            <Input
              id={`invite-url-${guardian.linkId}`}
              readOnly
              value={acceptUrl}
              className="font-mono text-xs"
              onFocus={(e) => e.currentTarget.select()}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onCopyInviteLink}
            >
              {copied ? (
                <Check className="h-4 w-4" />
              ) : (
                <Copy className="h-4 w-4" />
              )}
              {copied ? "Copied" : "Copy"}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            We don&apos;t store this link — once you leave this page it
            can&apos;t be shown again.
          </p>
        </div>
      )}

      {confirmUnlink && (
        <ConfirmUnlinkDialog
          guardianName={`${guardian.firstName} ${guardian.lastName}`}
          submitting={busy === "unlink"}
          onCancel={() => setConfirmUnlink(false)}
          onConfirm={onUnlink}
        />
      )}
    </li>
  );
}

// -------------------------------------------------------------------------
// AddGuardianPanel — toggle between Link-existing and Create-new modes.
// -------------------------------------------------------------------------

interface AddGuardianPanelProps {
  studentId: string;
  existingLinkedIds: string[];
  currentGuardians: StudentGuardianRefDto[];
  onCancel: () => void;
  onLinked: (next: StudentGuardianRefDto[]) => void;
}

type AddMode = "existing" | "new";

function AddGuardianPanel({
  studentId,
  existingLinkedIds,
  currentGuardians,
  onCancel,
  onLinked,
}: AddGuardianPanelProps) {
  const [mode, setMode] = useState<AddMode>("existing");

  return (
    <section className="flex flex-col gap-4 rounded-md border bg-card p-4">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold">Add guardian</h3>
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          <X className="h-4 w-4" />
        </Button>
      </div>

      <nav className="flex gap-1 border-b" role="tablist">
        {(["existing", "new"] as AddMode[]).map((m) => (
          <button
            key={m}
            type="button"
            role="tab"
            aria-selected={mode === m}
            onClick={() => setMode(m)}
            className={cn(
              "border-b-2 px-3 py-2 text-sm font-medium",
              mode === m
                ? "border-primary text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {m === "existing" ? "Link existing" : "Create new"}
          </button>
        ))}
      </nav>

      {mode === "existing" ? (
        <LinkExistingForm
          studentId={studentId}
          existingLinkedIds={existingLinkedIds}
          currentGuardians={currentGuardians}
          onLinked={onLinked}
        />
      ) : (
        <CreateAndLinkForm
          studentId={studentId}
          currentGuardians={currentGuardians}
          onLinked={onLinked}
        />
      )}
    </section>
  );
}

// -------------------------------------------------------------------------
// LinkExistingForm — search + pick + link.
// -------------------------------------------------------------------------

function LinkExistingForm({
  studentId,
  existingLinkedIds,
  currentGuardians,
  onLinked,
}: {
  studentId: string;
  existingLinkedIds: string[];
  currentGuardians: StudentGuardianRefDto[];
  onLinked: (next: StudentGuardianRefDto[]) => void;
}) {
  const [search, setSearch] = useState("");
  const [results, setResults] = useState<GuardianDto[]>([]);
  const [searching, setSearching] = useState(false);
  const [picked, setPicked] = useState<GuardianDto | null>(null);
  const [isPrimary, setIsPrimary] = useState(false);
  const [canPickup, setCanPickup] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const debounce = useRef<NodeJS.Timeout | null>(null);

  useEffect(() => {
    if (debounce.current) clearTimeout(debounce.current);
    if (search.trim().length === 0) {
      setResults([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    debounce.current = setTimeout(async () => {
      try {
        const res = await listGuardians({ search: search.trim(), limit: 10 });
        setResults(res.data);
      } catch (e) {
        toast.error(
          e instanceof ApiError ? e.message : "Could not search guardians.",
        );
      } finally {
        setSearching(false);
      }
    }, 250);
    return () => {
      if (debounce.current) clearTimeout(debounce.current);
    };
  }, [search]);

  async function onLink() {
    if (!picked) return;
    setSubmitting(true);
    try {
      const res = await linkExistingGuardian(studentId, {
        guardianId: picked.id,
        isPrimary,
        canPickup,
      });
      const ref: StudentGuardianRefDto = {
        id: res.guardian.id,
        linkId: res.link.id,
        firstName: res.guardian.firstName,
        lastName: res.guardian.lastName,
        relationship: res.guardian.relationship,
        phone: res.guardian.phone,
        email: res.guardian.email,
        portalStatus: res.guardian.portalStatus,
        isPrimary: res.link.isPrimary,
        canPickup: res.link.canPickup,
      };
      // If this link is primary, reflect the auto-demote on the existing
      // guardians too — the server already cleared them.
      const next = isPrimary
        ? [...currentGuardians.map((g) => ({ ...g, isPrimary: false })), ref]
        : [...currentGuardians, ref];
      onLinked(next);
      toast.success("Guardian linked.");
    } catch (e) {
      if (e instanceof ApiError && e.code === "GUARDIAN_ALREADY_LINKED") {
        toast.error("This guardian is already linked to this student.");
      } else {
        toast.error(
          e instanceof ApiError ? e.message : "Could not link guardian.",
        );
      }
    } finally {
      setSubmitting(false);
    }
  }

  const filteredResults = results.filter(
    (g) => !existingLinkedIds.includes(g.id),
  );

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <Label htmlFor="guardian-search">Search by name or phone</Label>
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            id="guardian-search"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPicked(null);
            }}
            placeholder="Adekunle, 08012345678…"
            className="pl-9"
            autoFocus
          />
        </div>
      </div>

      {search.trim().length > 0 && (
        <div className="rounded-md border bg-muted/20 p-2">
          {searching ? (
            <div className="flex items-center gap-2 px-2 py-1 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Searching…
            </div>
          ) : filteredResults.length === 0 ? (
            <p className="px-2 py-1 text-sm text-muted-foreground">
              No matching guardians.
            </p>
          ) : (
            <ul className="flex flex-col gap-1">
              {filteredResults.map((g) => (
                <li key={g.id}>
                  <button
                    type="button"
                    onClick={() => setPicked(g)}
                    className={cn(
                      "flex w-full items-center justify-between rounded-md px-2 py-2 text-left text-sm hover:bg-accent",
                      picked?.id === g.id && "bg-accent",
                    )}
                  >
                    <span className="flex flex-col">
                      <span className="font-medium">
                        {g.firstName} {g.lastName}
                      </span>
                      <span className="font-mono text-xs text-muted-foreground">
                        {g.phone}
                      </span>
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {RELATIONSHIP_LABELS[g.relationship as RelationshipDto] ??
                        g.relationship}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {picked && (
        <>
          <div className="flex flex-col gap-2 rounded-md border bg-background p-3 text-sm">
            <span className="text-xs uppercase tracking-wide text-muted-foreground">
              Selected
            </span>
            <span className="font-medium">
              {picked.firstName} {picked.lastName}
            </span>
            <span className="font-mono text-xs text-muted-foreground">
              {picked.phone}
            </span>
          </div>

          <LinkFlags
            isPrimary={isPrimary}
            canPickup={canPickup}
            onIsPrimaryChange={setIsPrimary}
            onCanPickupChange={setCanPickup}
            idPrefix="link"
          />

          <div className="flex gap-2">
            <Button
              type="button"
              onClick={onLink}
              disabled={submitting}
              className="flex-1"
            >
              {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
              Link guardian
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

// -------------------------------------------------------------------------
// CreateAndLinkForm — full guardian-fields form + link flags. Calls
// POST /students/:studentId/guardians/new (one transaction on the server).
// -------------------------------------------------------------------------

interface CreateFormValues {
  firstName: string;
  lastName: string;
  relationship: RelationshipDto | "";
  phone: string;
  email: string;
  occupation: string;
  employer: string;
  address: string;
  notes: string;
  isPrimary: boolean;
  canPickup: boolean;
}

function emptyValues(): CreateFormValues {
  return {
    firstName: "",
    lastName: "",
    relationship: "",
    phone: "",
    email: "",
    occupation: "",
    employer: "",
    address: "",
    notes: "",
    isPrimary: false,
    canPickup: true,
  };
}

function CreateAndLinkForm({
  studentId,
  currentGuardians,
  onLinked,
}: {
  studentId: string;
  currentGuardians: StudentGuardianRefDto[];
  onLinked: (next: StudentGuardianRefDto[]) => void;
}) {
  const [values, setValues] = useState<CreateFormValues>(emptyValues());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);

  function update<K extends keyof CreateFormValues>(
    key: K,
    value: CreateFormValues[K],
  ) {
    setValues((v) => ({ ...v, [key]: value }));
    setErrors((e) => {
      if (!(key in e)) return e;
      const { [key as string]: _ignored, ...rest } = e;
      return rest;
    });
  }

  function validate(): boolean {
    const next: Record<string, string> = {};
    if (!values.firstName.trim()) next.firstName = "First name is required.";
    if (!values.lastName.trim()) next.lastName = "Last name is required.";
    if (!values.relationship) next.relationship = "Pick a relationship.";
    if (!values.phone.trim()) next.phone = "Phone is required.";
    if (values.email.trim() && !values.email.includes("@")) {
      next.email = "Enter a valid email.";
    }
    setErrors(next);
    return Object.keys(next).length === 0;
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!validate()) return;
    setSubmitting(true);
    try {
      const payload: CreateAndLinkGuardianInput = {
        firstName: values.firstName.trim(),
        lastName: values.lastName.trim(),
        relationship: values.relationship as RelationshipDto,
        phone: values.phone.trim(),
        email: values.email.trim() === "" ? undefined : values.email.trim(),
        occupation:
          values.occupation.trim() === ""
            ? undefined
            : values.occupation.trim(),
        employer:
          values.employer.trim() === "" ? undefined : values.employer.trim(),
        address:
          values.address.trim() === "" ? undefined : values.address.trim(),
        notes: values.notes.trim() === "" ? undefined : values.notes.trim(),
        isPrimary: values.isPrimary,
        canPickup: values.canPickup,
      };
      const res = await createAndLinkGuardian(studentId, payload);
      const ref: StudentGuardianRefDto = {
        id: res.guardian.id,
        linkId: res.link.id,
        firstName: res.guardian.firstName,
        lastName: res.guardian.lastName,
        relationship: res.guardian.relationship,
        phone: res.guardian.phone,
        email: res.guardian.email,
        portalStatus: res.guardian.portalStatus,
        isPrimary: res.link.isPrimary,
        canPickup: res.link.canPickup,
      };
      const next = values.isPrimary
        ? [...currentGuardians.map((g) => ({ ...g, isPrimary: false })), ref]
        : [...currentGuardians, ref];
      onLinked(next);
      toast.success("Guardian created and linked.");
    } catch (err) {
      toast.error(
        err instanceof ApiError ? err.message : "Could not create guardian.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-3" noValidate>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor="g-firstName">First name</Label>
          <Input
            id="g-firstName"
            value={values.firstName}
            onChange={(e) => update("firstName", e.target.value)}
            aria-invalid={Boolean(errors.firstName)}
          />
          {errors.firstName && (
            <p className="text-sm text-destructive">{errors.firstName}</p>
          )}
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="g-lastName">Last name</Label>
          <Input
            id="g-lastName"
            value={values.lastName}
            onChange={(e) => update("lastName", e.target.value)}
            aria-invalid={Boolean(errors.lastName)}
          />
          {errors.lastName && (
            <p className="text-sm text-destructive">{errors.lastName}</p>
          )}
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="g-relationship">Relationship</Label>
          <select
            id="g-relationship"
            value={values.relationship}
            onChange={(e) =>
              update("relationship", e.target.value as RelationshipDto | "")
            }
            className="h-10 rounded-md border border-input bg-background px-3 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            aria-invalid={Boolean(errors.relationship)}
          >
            <option value="">Select…</option>
            {RELATIONSHIP_VALUES.map((r) => (
              <option key={r} value={r}>
                {RELATIONSHIP_LABELS[r]}
              </option>
            ))}
          </select>
          {errors.relationship && (
            <p className="text-sm text-destructive">{errors.relationship}</p>
          )}
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="g-phone">Phone</Label>
          <Input
            id="g-phone"
            type="tel"
            value={values.phone}
            onChange={(e) => update("phone", e.target.value)}
            placeholder="08012345678"
            aria-invalid={Boolean(errors.phone)}
          />
          {errors.phone && (
            <p className="text-sm text-destructive">{errors.phone}</p>
          )}
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="g-email">Email (optional)</Label>
          <Input
            id="g-email"
            type="email"
            value={values.email}
            onChange={(e) => update("email", e.target.value)}
            aria-invalid={Boolean(errors.email)}
          />
          {errors.email && (
            <p className="text-sm text-destructive">{errors.email}</p>
          )}
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="g-occupation">Occupation (optional)</Label>
          <Input
            id="g-occupation"
            value={values.occupation}
            onChange={(e) => update("occupation", e.target.value)}
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="g-employer">Employer (optional)</Label>
          <Input
            id="g-employer"
            value={values.employer}
            onChange={(e) => update("employer", e.target.value)}
          />
        </div>
        <div className="flex flex-col gap-1 md:col-span-2">
          <Label htmlFor="g-address">Address (optional)</Label>
          <Input
            id="g-address"
            value={values.address}
            onChange={(e) => update("address", e.target.value)}
          />
        </div>
        <div className="flex flex-col gap-1 md:col-span-2">
          <Label htmlFor="g-notes">Notes (optional)</Label>
          <textarea
            id="g-notes"
            rows={2}
            value={values.notes}
            onChange={(e) => update("notes", e.target.value)}
            className="rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
          />
        </div>
      </div>

      <LinkFlags
        isPrimary={values.isPrimary}
        canPickup={values.canPickup}
        onIsPrimaryChange={(v) => update("isPrimary", v)}
        onCanPickupChange={(v) => update("canPickup", v)}
        idPrefix="create"
      />

      <div className="flex gap-2">
        <Button type="submit" disabled={submitting} className="flex-1">
          {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
          <UserPlus className="mr-1 h-4 w-4" />
          Create and link
        </Button>
      </div>
    </form>
  );
}

function LinkFlags({
  isPrimary,
  canPickup,
  onIsPrimaryChange,
  onCanPickupChange,
  idPrefix,
}: {
  isPrimary: boolean;
  canPickup: boolean;
  onIsPrimaryChange: (v: boolean) => void;
  onCanPickupChange: (v: boolean) => void;
  idPrefix: string;
}) {
  return (
    <div className="flex flex-wrap gap-4 rounded-md border bg-muted/20 p-3">
      <label
        htmlFor={`${idPrefix}-isPrimary`}
        className="flex cursor-pointer items-center gap-2 text-sm"
      >
        <input
          id={`${idPrefix}-isPrimary`}
          type="checkbox"
          checked={isPrimary}
          onChange={(e) => onIsPrimaryChange(e.target.checked)}
          className="h-4 w-4 cursor-pointer"
        />
        Set as primary guardian
      </label>
      <label
        htmlFor={`${idPrefix}-canPickup`}
        className="flex cursor-pointer items-center gap-2 text-sm"
      >
        <input
          id={`${idPrefix}-canPickup`}
          type="checkbox"
          checked={canPickup}
          onChange={(e) => onCanPickupChange(e.target.checked)}
          className="h-4 w-4 cursor-pointer"
        />
        Allowed to pick up
      </label>
    </div>
  );
}

// -------------------------------------------------------------------------
// Confirm-unlink dialog — migrated onto the shared Dialog primitive during
// the Students & Staff restyle (Phase 2), same pass that migrated the
// StudentStatusActions confirm-dialog this one was written to match.
// -------------------------------------------------------------------------

function ConfirmUnlinkDialog({
  guardianName,
  submitting,
  onCancel,
  onConfirm,
}: {
  guardianName: string;
  submitting: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog open onOpenChange={(next) => { if (!next && !submitting) onCancel(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Unlink guardian</DialogTitle>
          <p className="text-sm text-muted-foreground">
            {guardianName} will no longer be linked to this student. The guardian
            record itself is preserved and can be re-linked later.
          </p>
        </DialogHeader>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={onCancel}
            disabled={submitting}
            className="flex-1"
          >
            Cancel
          </Button>
          <Button
            type="button"
            onClick={onConfirm}
            disabled={submitting}
            className="flex-1"
          >
            {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
            {submitting ? "Unlinking…" : "Unlink"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
