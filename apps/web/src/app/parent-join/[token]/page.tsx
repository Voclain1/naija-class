"use client";

import { use, useEffect, useState } from "react";

import type { PublicParentJoinDto } from "@school-kit/types";

import { BrandLoadingScreen } from "@/components/brand-loading-screen";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiError } from "@/lib/api-client";
import { getPublicParentJoin, submitParentJoin } from "@/lib/parent-join/parent-join-api";

// /parent-join/[token] — public parent self-onboarding
// (docs/modules/parent-join-link.md). The school shares one link with
// all parents; each parent types their own details and their child's
// name + class. Parents never pick from a list of children. Submitting
// creates no account and shows nothing about any child: the school
// reviews, and if approved the parent gets the ordinary invitation
// email to set a password.

type State =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; join: PublicParentJoinDto }
  | { status: "done"; schoolName: string; message: string };

interface ChildForm {
  childName: string;
  classArmId: string;
  dateOfBirth: string;
}

const RELATIONSHIPS = [
  { value: "MOTHER", label: "Mother" },
  { value: "FATHER", label: "Father" },
  { value: "GUARDIAN", label: "Guardian" },
  { value: "GRANDPARENT", label: "Grandparent" },
  { value: "UNCLE", label: "Uncle" },
  { value: "AUNT", label: "Aunt" },
  { value: "SIBLING", label: "Sibling" },
  { value: "OTHER", label: "Other" },
] as const;

interface Props {
  params: Promise<{ token: string }>;
}

export default function ParentJoinPage({ params }: Props) {
  const { token } = use(params);
  const [state, setState] = useState<State>({ status: "loading" });
  const [form, setForm] = useState({
    firstName: "",
    lastName: "",
    relationship: "MOTHER" as (typeof RELATIONSHIPS)[number]["value"],
    email: "",
    phone: "",
  });
  const [children, setChildren] = useState<ChildForm[]>([
    { childName: "", classArmId: "", dateOfBirth: "" },
  ]);
  const [consent, setConsent] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    getPublicParentJoin(token)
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

  const setChild = (index: number, key: keyof ChildForm, value: string) =>
    setChildren((rows) => rows.map((row, i) => (i === index ? { ...row, [key]: value } : row)));

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (state.status !== "ready") return;
    if (children.some((child) => !child.classArmId)) {
      setFormError("Please choose each child's class from the list.");
      return;
    }
    if (!consent) {
      setFormError("Please tick the consent box so the school can use your details.");
      return;
    }
    setSubmitting(true);
    setFormError(null);
    try {
      const res = await submitParentJoin(token, {
        ...form,
        children: children.map((child) => ({
          childName: child.childName,
          classArmId: child.classArmId,
          ...(child.dateOfBirth ? { dateOfBirth: child.dateOfBirth } : {}),
        })),
        ndprConsent: true,
      });
      setState({ status: "done", schoolName: state.join.schoolName, message: res.message });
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
          <h1 className="font-serif text-xl font-medium">Parent join link</h1>
          <p role="alert" className="mt-2 text-sm text-muted-foreground">
            {state.message}
          </p>
        </div>
      )}
      {state.status === "done" && (
        <div className="w-full max-w-md rounded-xl border bg-card p-6 text-center">
          <h1 className="font-serif text-xl font-medium">Details sent</h1>
          <p role="status" className="mt-2 text-sm text-muted-foreground">
            {state.message}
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
              Fill in your details and your child&apos;s name and class. The school will
              check them and email you an invitation to set your password and see your
              child&apos;s fees, results and timetable.
            </p>
          </div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <Label htmlFor="join-first">Your first name</Label>
              <Input id="join-first" required maxLength={60} value={form.firstName} onChange={set("firstName")} autoComplete="given-name" />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="join-last">Your last name</Label>
              <Input id="join-last" required maxLength={60} value={form.lastName} onChange={set("lastName")} autoComplete="family-name" />
            </div>
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="join-relationship">You are the child&apos;s</Label>
            <select
              id="join-relationship"
              className="h-10 rounded-md border border-input bg-background px-2 text-sm"
              value={form.relationship}
              onChange={(e) =>
                setForm((f) => ({
                  ...f,
                  relationship: e.target.value as (typeof RELATIONSHIPS)[number]["value"],
                }))
              }
            >
              {RELATIONSHIPS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="join-email">Email</Label>
            <Input id="join-email" type="email" required maxLength={254} value={form.email} onChange={set("email")} autoComplete="email" />
            <p className="text-xs text-muted-foreground">
              Use an email you can open — your invitation will be sent there, and you will
              sign in with it.
            </p>
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="join-phone">Phone number</Label>
            <Input id="join-phone" type="tel" required maxLength={30} value={form.phone} onChange={set("phone")} autoComplete="tel" />
          </div>

          {children.map((child, index) => (
            <fieldset key={index} className="flex flex-col gap-3 rounded-lg border p-3">
              <legend className="px-1 text-sm font-medium">
                {children.length > 1 ? `Child ${index + 1}` : "Your child"}
              </legend>
              <div className="flex flex-col gap-1">
                <Label htmlFor={`join-child-name-${index}`}>Child&apos;s full name</Label>
                <Input
                  id={`join-child-name-${index}`}
                  required
                  maxLength={120}
                  placeholder="As the school has it, e.g. Adaeze Okafor"
                  value={child.childName}
                  onChange={(e) => setChild(index, "childName", e.target.value)}
                />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor={`join-child-class-${index}`}>Child&apos;s class</Label>
                <select
                  id={`join-child-class-${index}`}
                  required
                  className="h-10 rounded-md border border-input bg-background px-2 text-sm"
                  value={child.classArmId}
                  onChange={(e) => setChild(index, "classArmId", e.target.value)}
                >
                  <option value="">Choose class</option>
                  {state.join.classes.map((cls) => (
                    <option key={cls.id} value={cls.id}>
                      {cls.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor={`join-child-dob-${index}`}>
                  Child&apos;s date of birth (if you know it)
                </Label>
                <Input
                  id={`join-child-dob-${index}`}
                  type="date"
                  value={child.dateOfBirth}
                  onChange={(e) => setChild(index, "dateOfBirth", e.target.value)}
                />
              </div>
              {children.length > 1 && (
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => setChildren((rows) => rows.filter((_, i) => i !== index))}
                >
                  Remove this child
                </Button>
              )}
            </fieldset>
          ))}
          {children.length < 6 && (
            <Button
              type="button"
              variant="outline"
              onClick={() =>
                setChildren((rows) => [...rows, { childName: "", classArmId: "", dateOfBirth: "" }])
              }
            >
              Add another child
            </Button>
          )}

          <label className="flex items-start gap-2 text-sm text-muted-foreground">
            <input
              type="checkbox"
              checked={consent}
              onChange={(e) => setConsent(e.target.checked)}
              className="mt-1"
            />
            I agree that {state.join.schoolName} can use these details to create my parent
            account and link me to my child.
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
