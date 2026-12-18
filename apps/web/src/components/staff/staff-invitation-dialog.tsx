"use client";

import { useRef, useState } from "react";

import type { InvitationEmailDelivery, PendingInvitationDto } from "@school-kit/types";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { ApiError } from "@/lib/api-client";
import { resendInvitation, revokeInvitation } from "@/lib/users/users-api";

export function StaffInvitationDialog({ invitation, canResend, onClose, onResent, onRevoked }: {
  invitation: PendingInvitationDto;
  canResend: boolean;
  onClose: () => void;
  onResent: (id: string, next: PendingInvitationDto) => void;
  onRevoked: (id: string) => void;
}) {
  const [operation, setOperation] = useState<"resend" | "revoke" | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [emailDelivery, setEmailDelivery] = useState<InvitationEmailDelivery | null>(null);
  const [copied, setCopied] = useState(false);

  async function confirm() {
    if (pending.current || !operation || (operation === "resend" && !canResend)) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      if (operation === "resend") {
        const result = await resendInvitation(invitation.id);
        onResent(invitation.id, { ...invitation, ...result.invitation });
        setLink(result.acceptUrl);
        setEmailDelivery(result.emailDelivery);
        setCopied(false);
        setOperation(null);
      } else {
        await revokeInvitation(invitation.id);
        onRevoked(invitation.id);
      }
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : "Could not update the invitation. Try again.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !pending.current) onClose(); }}>
      <DialogContent
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          (document.getElementById(`staff-actions-${invitation.id}`) ?? document.getElementById("staff-search"))?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle className="pr-6">{operation === "revoke" ? "Revoke invitation?" : operation === "resend" ? "Issue a new link?" : "Manage invitation"}</DialogTitle>
          <DialogDescription className="break-all">{invitation.email}</DialogDescription>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">
          {operation
            ? "The current invitation link will stop working."
            : `Expires ${new Date(invitation.expiresAt).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" })}.`}
        </p>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {link && !operation && (
          <div className="space-y-2">
            <p role="status" className="text-sm">
              {emailDelivery === "ACCEPTED"
                ? "New invitation emailed. The link is also ready to share."
                : emailDelivery === "UNKNOWN"
                  ? "We couldn't confirm the email was delivered — share this link to be sure."
                  : "The email could not be sent — share this link yourself."}
            </p>
            <Input aria-label="New invitation link" readOnly value={link} onFocus={(event) => event.currentTarget.select()} />
            <Button variant="outline" onClick={async () => {
              try {
                await navigator.clipboard.writeText(link);
                setCopied(true);
              } catch {
                setError("Select and copy the link manually.");
              }
            }}>{copied ? "Copied" : "Copy link"}</Button>
          </div>
        )}
        <DialogFooter className="gap-2 sm:space-x-0">
          {operation ? (
            <>
              <Button variant="outline" disabled={busy} onClick={() => { setOperation(null); setError(null); }}>Back</Button>
              <Button variant={operation === "revoke" ? "destructive" : "default"} disabled={busy} onClick={() => void confirm()}>
                {busy ? "Updating…" : operation === "revoke" ? "Revoke invitation" : "Issue new link"}
              </Button>
            </>
          ) : (
            <>
              <Button variant="outline" onClick={() => { setOperation("revoke"); setError(null); }}>Revoke invitation</Button>
              {canResend && <Button onClick={() => { setOperation("resend"); setError(null); }}>New link</Button>}
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
