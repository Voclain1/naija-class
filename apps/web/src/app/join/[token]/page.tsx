"use client";

import { use, useEffect, useState } from "react";

import type { PublicStaffJoinDto } from "@school-kit/types";

import { BrandLoadingScreen } from "@/components/brand-loading-screen";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiError } from "@/lib/api-client";
import { getPublicStaffJoin, submitStaffJoin } from "@/lib/staff-join/staff-join-api";

// /join/[token] — public staff self-onboarding (docs/modules/staff-join-link.md).
// The school shares one link with all staff; each person submits their own
// details here. Submitting creates no account: the school reviews, and if
// approved the person gets the ordinary invitation email to set a password.

type State =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; join: PublicStaffJoinDto }
  | { status: "done"; schoolName: string };

interface Props {
  params: Promise<{ token: string }>;
}

export default function StaffJoinPage({ params }: Props) {
  const { token } = use(params);
  const [state, setState] = useState<State>({ status: "loading" });
  const [form, setForm] = useState({
    firstName: "",
    lastName: "",
    email: "",
    phone: "",
    position: "",
  });
  const [consent, setConsent] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    getPublicStaffJoin(token)
      .then((join) => {
        if (!cancelled) setState({ status: "ready", join });
      })
      .catch((error) => {
        if (cancelled) return;
        setState({
          status: "error",
          message:
            error instanceof ApiError
              ? error.message
              : "This join link is not valid. Ask the school for a new one.",
        });
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  const set = (key: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm((f) => ({ ...f, [key]: e.target.value }));

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (state.status !== "ready") return;
    if (!consent) {
      setFormError("Please tick the consent box so the school can use your details.");
      return;
    }
    setSubmitting(true);
    setFormError(null);
    try {
      await submitStaffJoin(token, { ...form, ndprConsent: true });
      setState({ status: "done", schoolName: state.join.schoolName });
    } catch (error) {
      setFormError(
        error instanceof ApiError
          ? error.message
          : "Could not send your details. Check your connection and try again.",
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-muted/40 p-4">
      {state.status === "loading" && <BrandLoadingScreen />}
      {state.status === "error" && (
        <div className="w-full max-w-md rounded-xl border bg-card p-6 text-center">
          <h1 className="font-serif text-xl font-medium">Join link</h1>
          <p role="alert" className="mt-2 text-sm text-muted-foreground">
            {state.message}
          </p>
        </div>
      )}
      {state.status === "done" && (
        <div className="w-full max-w-md rounded-xl border bg-card p-6 text-center">
          <h1 className="font-serif text-xl font-medium">Details sent</h1>
          <p role="status" className="mt-2 text-sm text-muted-foreground">
            Thank you. {state.schoolName} will review your details. If approved, you will
            get an email invitation to set your password and sign in.
          </p>
        </div>
      )}
      {state.status === "ready" && (
        <form
          onSubmit={onSubmit}
          className="flex w-full max-w-md flex-col gap-4 rounded-xl border bg-card p-6"
        >
          <div>
            <h1 className="font-serif text-xl font-medium">
              Join {state.join.schoolName} on SchoolKit
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Fill in your details. The school will review them and email you an
              invitation to set your password.
            </p>
          </div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <Label htmlFor="join-first">First name</Label>
              <Input id="join-first" required maxLength={60} value={form.firstName} onChange={set("firstName")} autoComplete="given-name" />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="join-last">Last name</Label>
              <Input id="join-last" required maxLength={60} value={form.lastName} onChange={set("lastName")} autoComplete="family-name" />
            </div>
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="join-email">Email</Label>
            <Input id="join-email" type="email" required maxLength={254} value={form.email} onChange={set("email")} autoComplete="email" />
            <p className="text-xs text-muted-foreground">
              Use an email you can open — your invitation will be sent there.
            </p>
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="join-phone">Phone number</Label>
            <Input id="join-phone" type="tel" required maxLength={30} value={form.phone} onChange={set("phone")} autoComplete="tel" />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="join-position">Your position at the school</Label>
            <Input
              id="join-position"
              required
              maxLength={120}
              placeholder="e.g. Maths teacher, Bursar, Secretary"
              value={form.position}
              onChange={set("position")}
            />
          </div>
          <label className="flex items-start gap-2 text-sm text-muted-foreground">
            <input
              type="checkbox"
              checked={consent}
              onChange={(e) => setConsent(e.target.checked)}
              className="mt-1"
            />
            I agree that {state.join.schoolName} can use these details to create my
            SchoolKit account.
          </label>
          {formError && (
            <p role="alert" className="text-sm text-destructive">
              {formError}
            </p>
          )}
          <Button type="submit" disabled={submitting}>
            {submitting ? "Sending…" : "Send my details"}
          </Button>
        </form>
      )}
    </div>
  );
}
