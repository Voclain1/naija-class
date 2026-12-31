"use client";

import { Check, Copy, Link2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import type {
  ParentJoinLinkDto,
  ParentJoinMatchTier,
  ParentJoinRequestDto,
} from "@school-kit/types";

import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api-client";
import {
  approveParentJoinRequest,
  bulkApproveParentJoinStrong,
  createParentJoinLink,
  listParentJoinLinks,
  listParentJoinRequests,
  rejectParentJoinRequest,
  revokeParentJoinLink,
  unlinkParentJoinRequest,
} from "@/lib/parent-join/parent-join-api";

// Parent join link panel on the Guardians page
// (docs/modules/parent-join-link.md). Share one link with all parents;
// each parent types their child's name and class, the system sorts
// claims into Strong / Check carefully / No match, and only Strong
// claims can be approved in bulk. Nobody gets portal access before
// approval; approving sends the ordinary invitation email.

const TIER_HEADING: Record<ParentJoinMatchTier, string> = {
  STRONG: "Strong matches",
  CHECK: "Check carefully",
  NO_MATCH: "No match",
};

const TIER_BLURB: Record<ParentJoinMatchTier, string> = {
  STRONG: "Exact name and class, nobody else claiming the child. Safe to approve together.",
  CHECK: "Something needs your eyes first — these are never approved in bulk.",
  NO_MATCH: "No student with a similar name. Reject, or check the spelling with the parent.",
};

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

export function ParentJoinPanel() {
  const [links, setLinks] = useState<ParentJoinLinkDto[]>([]);
  const [requests, setRequests] = useState<ParentJoinRequestDto[]>([]);
  const [approved, setApproved] = useState<ParentJoinRequestDto[]>([]);
  const [joinUrl, setJoinUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [chosenStudent, setChosenStudent] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    try {
      const [linkRes, requestRes, approvedRes] = await Promise.all([
        listParentJoinLinks(),
        listParentJoinRequests("PENDING"),
        listParentJoinRequests("APPROVED"),
      ]);
      setLinks(linkRes.data);
      setRequests(requestRes.data);
      setApproved(approvedRes.data.filter((r) => r.studentGuardianId && !r.unlinkedAt).slice(0, 20));
    } catch (e) {
      setError(errorMessage(e, "Could not load the parent join link."));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const liveLink = links.find(
    (l) => !l.revokedAt && new Date(l.expiresAt).getTime() > Date.now(),
  );
  const strongCount = requests.filter((r) => r.matchTier === "STRONG").length;

  const create = async () => {
    setBusy("create");
    setError(null);
    setNotice(null);
    try {
      const res = await createParentJoinLink();
      setJoinUrl(res.joinUrl);
      setCopied(false);
      await load();
    } catch (e) {
      setError(errorMessage(e, "Could not create the join link."));
    } finally {
      setBusy(null);
    }
  };

  const revoke = async () => {
    if (!liveLink) return;
    setBusy("revoke");
    setError(null);
    try {
      await revokeParentJoinLink(liveLink.id);
      setJoinUrl(null);
      setNotice("Join link switched off. Parents can no longer submit through it.");
      await load();
    } catch (e) {
      setError(errorMessage(e, "Could not switch off the join link."));
    } finally {
      setBusy(null);
    }
  };

  const copy = async () => {
    if (!joinUrl) return;
    try {
      await navigator.clipboard.writeText(joinUrl);
      setCopied(true);
    } catch {
      setError("Copy failed — select the link and copy it manually.");
    }
  };

  const bulkApprove = async () => {
    setBusy("bulk");
    setError(null);
    setNotice(null);
    try {
      const res = await bulkApproveParentJoinStrong();
      setNotice(
        res.skipped.length > 0
          ? `Approved ${res.approved} parent${res.approved === 1 ? "" : "s"}. ${res.skipped.length} moved to Check carefully because something changed.`
          : `Approved ${res.approved} parent${res.approved === 1 ? "" : "s"}. Invitation emails sent.`,
      );
      await load();
    } catch (e) {
      setError(errorMessage(e, "Could not approve the strong matches."));
    } finally {
      setBusy(null);
    }
  };

  const approve = async (request: ParentJoinRequestDto) => {
    const studentId =
      chosenStudent[request.id] ??
      request.matchedStudentId ??
      request.candidates[0]?.studentId;
    setBusy(request.id);
    setError(null);
    setNotice(null);
    try {
      const res = await approveParentJoinRequest(request.id, studentId ? { studentId } : {});
      setNotice(
        res.invitationStatus === "SENT"
          ? `Approved ${request.firstName} ${request.lastName}. Invitation sent to ${request.email} — copy link: ${res.acceptUrl}`
          : res.invitationStatus === "ALREADY_ACTIVE"
            ? `Approved ${request.firstName} ${request.lastName}. They already have portal access and can sign in.`
            : res.invitationStatus === "ALREADY_INVITED"
              ? `Approved ${request.firstName} ${request.lastName}. An invitation is already on its way to ${request.email}.`
              : `Approved ${request.firstName} ${request.lastName}, but the invitation could not be sent. Invite them from the list below.`,
      );
      await load();
    } catch (e) {
      setError(errorMessage(e, "Could not approve this request."));
    } finally {
      setBusy(null);
    }
  };

  const reject = async (request: ParentJoinRequestDto) => {
    setBusy(request.id);
    setError(null);
    try {
      await rejectParentJoinRequest(request.id);
      await load();
    } catch (e) {
      setError(errorMessage(e, "Could not reject this request."));
    } finally {
      setBusy(null);
    }
  };

  const unlink = async (request: ParentJoinRequestDto) => {
    setBusy(request.id);
    setError(null);
    setNotice(null);
    try {
      await unlinkParentJoinRequest(request.id);
      setNotice(
        `Removed ${request.firstName} ${request.lastName}'s access to ${request.childName}.`,
      );
      await load();
    } catch (e) {
      setError(errorMessage(e, "Could not remove this parent's access."));
    } finally {
      setBusy(null);
    }
  };

  const renderRequest = (request: ParentJoinRequestDto) => {
    const candidateId =
      chosenStudent[request.id] ??
      request.matchedStudentId ??
      request.candidates[0]?.studentId ??
      "";
    return (
      <div
        key={request.id}
        className="flex min-w-0 flex-wrap items-center gap-3 rounded-lg border p-3"
      >
        <div className="min-w-0 flex-1">
          <p className="font-medium">
            {request.firstName} {request.lastName}
            <span className="ml-2 text-sm font-normal text-muted-foreground">
              {request.relationship.toLowerCase()} of {request.childName}
              {request.classArmName ? ` · ${request.classArmName}` : ""}
            </span>
          </p>
          <p className="break-all text-sm text-muted-foreground">
            {request.email} · {request.phone}
          </p>
          {request.matchReasons.length > 0 && (
            <p className="text-sm text-muted-foreground">
              {request.matchReasons.join("; ")}.
            </p>
          )}
          {request.candidates.length > 0 && (
            <label className="mt-1 flex flex-wrap items-center gap-2 text-sm">
              Child
              <select
                aria-label={`Child for ${request.firstName} ${request.lastName}`}
                className="h-10 max-w-full rounded-md border border-input bg-background px-2 text-sm"
                value={candidateId}
                onChange={(e) =>
                  setChosenStudent((s) => ({ ...s, [request.id]: e.target.value }))
                }
              >
                {request.candidates.map((candidate) => (
                  <option key={candidate.studentId} value={candidate.studentId}>
                    {candidate.studentName}
                    {candidate.classArmName ? ` — ${candidate.classArmName}` : ""}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
        <Button
          onClick={() => void approve(request)}
          disabled={busy !== null || request.candidates.length === 0}
        >
          {busy === request.id ? "Working…" : "Approve"}
        </Button>
        <Button variant="ghost" onClick={() => void reject(request)} disabled={busy !== null}>
          Reject
        </Button>
      </div>
    );
  };

  return (
    <section
      aria-label="Parent join link"
      className="flex flex-col gap-3 rounded-xl border bg-card p-4 print:hidden"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-base font-semibold">
            <Link2 className="h-4 w-4" /> Parent join link
          </h2>
          <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
            Share one link with all your parents, for example in the parents&apos; WhatsApp
            group. Each parent fills in their own details and their child&apos;s name and
            class. You approve here, and they get an email invitation to set their password.
            Nobody sees a child&apos;s record before you approve.
          </p>
          {liveLink && !joinUrl && (
            <p className="mt-1 text-sm text-muted-foreground">
              A join link is live until {new Date(liveLink.expiresAt).toLocaleDateString()}.
              The link itself is shown only when created — create a new one if you need to
              share it again (the old one stops working).
            </p>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => void create()} disabled={busy !== null}>
            {busy === "create" ? "Creating…" : liveLink ? "New link" : "Create join link"}
          </Button>
          {liveLink && (
            <Button variant="ghost" onClick={() => void revoke()} disabled={busy !== null}>
              Switch off
            </Button>
          )}
        </div>
      </div>

      {joinUrl && (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <code className="min-w-0 flex-1 break-all rounded-md bg-muted px-3 py-2 text-sm">
            {joinUrl}
          </code>
          <Button variant="outline" onClick={() => void copy()}>
            {copied ? <Check className="mr-1 h-4 w-4" /> : <Copy className="mr-1 h-4 w-4" />}
            {copied ? "Copied" : "Copy link"}
          </Button>
        </div>
      )}

      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="break-all text-sm text-muted-foreground">
          {notice}
        </p>
      )}

      {requests.length > 0 && (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold">
              Waiting for approval ({requests.length})
            </h3>
            {strongCount > 0 && (
              <Button onClick={() => void bulkApprove()} disabled={busy !== null}>
                {busy === "bulk"
                  ? "Approving…"
                  : `Approve all strong matches (${strongCount})`}
              </Button>
            )}
          </div>
          {(Object.keys(TIER_HEADING) as ParentJoinMatchTier[]).map((tier) => {
            const tierRequests = requests.filter((r) => r.matchTier === tier);
            if (tierRequests.length === 0) return null;
            return (
              <div key={tier} className="flex flex-col gap-2">
                <div>
                  <h4 className="text-sm font-semibold">
                    {TIER_HEADING[tier]} ({tierRequests.length})
                  </h4>
                  <p className="text-sm text-muted-foreground">{TIER_BLURB[tier]}</p>
                </div>
                {tierRequests.map(renderRequest)}
              </div>
            );
          })}
        </div>
      )}

      {approved.length > 0 && (
        <div className="flex flex-col gap-2">
          <h3 className="text-sm font-semibold">Recently approved</h3>
          <p className="text-sm text-muted-foreground">
            Approved the wrong parent? Remove their access to that child here — it ends
            immediately.
          </p>
          {approved.map((request) => (
            <div
              key={request.id}
              className="flex min-w-0 flex-wrap items-center gap-3 rounded-lg border p-3"
            >
              <p className="min-w-0 flex-1 text-sm">
                <span className="font-medium">
                  {request.firstName} {request.lastName}
                </span>{" "}
                <span className="text-muted-foreground">
                  — {request.childName}
                  {request.classArmName ? ` · ${request.classArmName}` : ""}
                </span>
              </p>
              <Button
                variant="ghost"
                onClick={() => void unlink(request)}
                disabled={busy !== null}
              >
                {busy === request.id ? "Working…" : "Remove access"}
              </Button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
