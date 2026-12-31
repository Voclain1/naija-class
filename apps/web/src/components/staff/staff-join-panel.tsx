"use client";

import { Check, Copy, Link2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import type { StaffJoinLinkDto, StaffJoinRequestDto, StaffJoinRoleKey } from "@school-kit/types";

import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api-client";
import {
  approveStaffJoinRequest,
  createStaffJoinLink,
  listStaffJoinLinks,
  listStaffJoinRequests,
  rejectStaffJoinRequest,
  revokeStaffJoinLink,
} from "@/lib/staff-join/staff-join-api";

// Staff join link panel on the Staff page (docs/modules/staff-join-link.md).
// One link to share with all staff (WhatsApp group etc.); submissions wait
// here for approval. Approving issues the ordinary invitation email and
// shows its copy link, exactly like Add staff.

const ROLE_OPTIONS: Array<{ key: StaffJoinRoleKey; label: string }> = [
  { key: "teacher", label: "Teacher" },
  { key: "bursar", label: "Bursar" },
  { key: "secretary", label: "Secretary" },
  { key: "health_officer", label: "Health officer" },
  { key: "librarian", label: "Librarian" },
  { key: "house_master", label: "House master" },
  { key: "storekeeper", label: "Storekeeper" },
  { key: "admin", label: "Administrator (owner only)" },
];

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

export function StaffJoinPanel() {
  const [links, setLinks] = useState<StaffJoinLinkDto[]>([]);
  const [requests, setRequests] = useState<StaffJoinRequestDto[]>([]);
  const [joinUrl, setJoinUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [roles, setRoles] = useState<Record<string, StaffJoinRoleKey>>({});

  const load = useCallback(async () => {
    try {
      const [linkRes, requestRes] = await Promise.all([
        listStaffJoinLinks(),
        listStaffJoinRequests(),
      ]);
      setLinks(linkRes.data);
      setRequests(requestRes.data);
    } catch (e) {
      setError(errorMessage(e, "Could not load the staff join link."));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const liveLink = links.find(
    (l) => !l.revokedAt && new Date(l.expiresAt).getTime() > Date.now(),
  );

  const create = async () => {
    setBusy("create");
    setError(null);
    setNotice(null);
    try {
      const res = await createStaffJoinLink();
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
      await revokeStaffJoinLink(liveLink.id);
      setJoinUrl(null);
      setNotice("Join link switched off. Nobody can submit through it now.");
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

  const approve = async (request: StaffJoinRequestDto) => {
    setBusy(request.id);
    setError(null);
    setNotice(null);
    try {
      const res = await approveStaffJoinRequest(request.id, {
        roleKey: roles[request.id] ?? "teacher",
      });
      setNotice(
        `Approved ${request.firstName} ${request.lastName}. Invitation sent to ${request.email} — copy link: ${res.acceptUrl}`,
      );
      await load();
    } catch (e) {
      setError(errorMessage(e, "Could not approve this request."));
    } finally {
      setBusy(null);
    }
  };

  const reject = async (request: StaffJoinRequestDto) => {
    setBusy(request.id);
    setError(null);
    try {
      await rejectStaffJoinRequest(request.id);
      await load();
    } catch (e) {
      setError(errorMessage(e, "Could not reject this request."));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section
      aria-label="Staff join link"
      className="flex flex-col gap-3 rounded-xl border bg-card p-4 print:hidden"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-base font-semibold">
            <Link2 className="h-4 w-4" /> Staff join link
          </h2>
          <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
            Share one link with all your staff. Each person fills in their own details,
            you approve here, and they get an email invitation to set their password.
            Nobody gets an account before you approve.
          </p>
          {liveLink && !joinUrl && (
            <p className="mt-1 text-sm text-muted-foreground">
              A join link is live until{" "}
              {new Date(liveLink.expiresAt).toLocaleDateString()}. The link itself is
              shown only when created — create a new one if you need to share it again
              (the old one stops working).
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
        <div className="flex flex-col gap-2">
          <h3 className="text-sm font-semibold">
            Waiting for approval ({requests.length})
          </h3>
          {requests.map((request) => (
            <div
              key={request.id}
              className="flex min-w-0 flex-wrap items-center gap-3 rounded-lg border p-3"
            >
              <div className="min-w-0 flex-1">
                <p className="font-medium">
                  {request.firstName} {request.lastName}
                  <span className="ml-2 text-sm font-normal text-muted-foreground">
                    {request.position}
                  </span>
                </p>
                <p className="break-all text-sm text-muted-foreground">
                  {request.email} · {request.phone}
                </p>
              </div>
              <label className="flex items-center gap-2 text-sm">
                Role
                <select
                  aria-label={`Role for ${request.firstName} ${request.lastName}`}
                  className="h-10 rounded-md border border-input bg-background px-2 text-sm"
                  value={roles[request.id] ?? "teacher"}
                  onChange={(e) =>
                    setRoles((r) => ({ ...r, [request.id]: e.target.value as StaffJoinRoleKey }))
                  }
                >
                  {ROLE_OPTIONS.map((option) => (
                    <option key={option.key} value={option.key}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
              <Button onClick={() => void approve(request)} disabled={busy !== null}>
                {busy === request.id ? "Working…" : "Approve"}
              </Button>
              <Button
                variant="ghost"
                onClick={() => void reject(request)}
                disabled={busy !== null}
              >
                Reject
              </Button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
