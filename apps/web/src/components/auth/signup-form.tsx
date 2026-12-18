"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { Eye, EyeOff, Loader2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";

import { signupOwnerSchema, type SignupOwnerInput } from "@school-kit/types";

import { SchoolConsentText } from "@/components/legal/legal-links";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiError } from "@/lib/api-client";
import { useAuth } from "@/lib/auth/use-auth";
import { previewSchoolAddress } from "@/lib/school-address/school-address-api";

// School owner signup. Calls POST /auth/signup-owner via auth-provider's
// signup(), which stores the bearer, fetches /auth/me, fires the
// signup_completed PostHog event, and identifies the user. We then push
// the user into the onboarding wizard at step 1.
export function SignupForm() {
  const { signup } = useAuth();
  const router = useRouter();
  const [submitting, setSubmitting] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [emailTaken, setEmailTaken] = useState(false);

  const form = useForm<SignupOwnerInput>({
    resolver: zodResolver(signupOwnerSchema),
    defaultValues: {
      schoolName: "",
      // schoolSlug is deliberately absent — the API derives it from
      // schoolName (see signup-owner.dto.ts). Sending "" would fail the
      // slug regex, so it must be omitted, not blanked.
      ownerFirstName: "",
      ownerLastName: "",
      ownerEmail: "",
      ownerPhone: "",
      password: "",
      // react-hook-form's default value type cannot satisfy z.literal(true);
      // we coerce to the literal type and set the value via the checkbox.
      ndprConsent: false as unknown as true,
    },
    mode: "onTouched",
  });

  const onSubmit = form.handleSubmit(async (values) => {
    setSubmitting(true);
    setEmailTaken(false);
    try {
      await signup(values);
      router.replace("/onboarding/1");
      // Keep the button in its loading state until navigation completes;
      // resetting here made a successful submit look like it failed.
      return;
    } catch (error) {
      if (error instanceof ApiError) {
        // EMAIL_TAKEN / PHONE_TAKEN — map to the offending field so the
        // user can fix it without re-typing.
        //
        // SCHOOL_SLUG_TAKEN is deliberately NOT handled here any more: this
        // form doesn't collect a slug, so there's no field to attach the
        // error to and nothing the user could do about it. The server
        // resolves collisions itself by suffixing (bright-star-academy-2),
        // so the code should be unreachable from this form; if it somehow
        // fires, it falls through to the generic toast below rather than
        // silently doing nothing.
        if (error.code === "EMAIL_TAKEN") {
          setEmailTaken(true);
          form.setError("ownerEmail", {
            type: "manual",
            message: "An account already exists for this email.",
          });
        } else if (error.code === "PHONE_TAKEN") {
          form.setError("ownerPhone", {
            type: "manual",
            message: "An account already exists for this phone number.",
          });
        } else {
          toast.error(error.message);
        }
      } else {
        toast.error("Could not reach the server. Try again in a moment.");
      }
    } finally {
      setSubmitting(false);
    }
  });

  return (
    <Card className="w-full max-w-md">
      <CardHeader>
        <CardTitle>Create your school</CardTitle>
        <CardDescription>
          Set up your SchoolKit account. Onboarding takes about five minutes.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form method="post" onSubmit={onSubmit} className="flex flex-col gap-4" noValidate>
          <Field
            label="School name"
            id="schoolName"
            register={form.register("schoolName")}
            error={form.formState.errors.schoolName?.message}
            autoFocus
          />
          <AddressPreview name={form.watch("schoolName")} />
          <div className="flex gap-2">
            <div className="flex-1">
              <Field
                label="First name"
                id="ownerFirstName"
                register={form.register("ownerFirstName")}
                error={form.formState.errors.ownerFirstName?.message}
                autoComplete="given-name"
              />
            </div>
            <div className="flex-1">
              <Field
                label="Last name"
                id="ownerLastName"
                register={form.register("ownerLastName")}
                error={form.formState.errors.ownerLastName?.message}
                autoComplete="family-name"
              />
            </div>
          </div>
          <Field
            label="Email"
            id="ownerEmail"
            type="email"
            register={form.register("ownerEmail")}
            error={form.formState.errors.ownerEmail?.message}
            autoComplete="email"
            description="This will be your sign-in email."
          />
          {emailTaken && (
            <p className="text-sm text-muted-foreground">
              Already registered?{" "}
              <Link href={`/login?email=${encodeURIComponent(form.getValues("ownerEmail"))}`} className="underline">
                Sign in
              </Link>{" "}
              or{" "}
              <Link href={`/forgot-password?email=${encodeURIComponent(form.getValues("ownerEmail"))}`} className="underline">
                reset your password
              </Link>
              .
            </p>
          )}
          <Field
            label="Phone"
            id="ownerPhone"
            type="tel"
            register={form.register("ownerPhone")}
            error={form.formState.errors.ownerPhone?.message}
            autoComplete="tel"
            description="e.g. 08012345678 or +2348012345678."
          />
          <Field
            label="Password"
            id="password"
            type={showPassword ? "text" : "password"}
            trailing={
              <button
                type="button"
                aria-label={showPassword ? "Hide characters" : "Show characters"}
                aria-controls="password"
                aria-pressed={showPassword}
                className="absolute inset-y-0 right-0 flex items-center px-3 text-muted-foreground"
                onClick={() => setShowPassword((v) => !v)}
              >
                {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            }
            register={form.register("password")}
            error={form.formState.errors.password?.message}
            autoComplete="new-password"
            description="At least 8 characters, with an uppercase letter, a lowercase letter, a number, and a symbol (e.g. !)."
          />

          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              {...form.register("ndprConsent")}
              aria-invalid={Boolean(form.formState.errors.ndprConsent)}
            />
            <SchoolConsentText />
          </label>
          {form.formState.errors.ndprConsent && (
            <p className="text-sm text-destructive">
              {form.formState.errors.ndprConsent.message}
            </p>
          )}

          <Button type="submit" disabled={submitting} className="mt-2">
            {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
            {submitting ? "Creating…" : "Create school"}
          </Button>

          <p className="mt-2 text-center text-sm text-muted-foreground">
            Already have an account?{" "}
            <Link href="/login" className="underline">
              Sign in
            </Link>
          </p>
        </form>
      </CardContent>
    </Card>
  );
}

function Field({
  label,
  id,
  type = "text",
  register,
  error,
  description,
  autoComplete,
  autoFocus,
  required = true,
  trailing,
}: {
  label: string;
  id: string;
  type?: string;
  register: ReturnType<ReturnType<typeof useForm>["register"]>;
  error?: string;
  description?: string;
  autoComplete?: string;
  autoFocus?: boolean;
  required?: boolean;
  trailing?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id}>
        {label}
        {required && (
          <span aria-hidden="true" className="text-destructive"> *</span>
        )}
      </Label>
      <div className="relative">
        <Input
          id={id}
          type={type}
          autoComplete={autoComplete}
          autoFocus={autoFocus}
          required={required}
          {...register}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? `${id}-error` : description ? `${id}-description` : undefined}
        />
        {trailing}
      </div>
      {description && (
        <p id={`${id}-description`} className="text-xs text-muted-foreground">{description}</p>
      )}
      {error && (
        <p id={`${id}-error`} role="alert" className="text-sm text-destructive">{error}</p>
      )}
    </div>
  );
}

// "Your school's web address will be …" under the school name, as it is typed
// (docs/modules/school-addresses.md). A preview only: the address is fixed when
// the school is created, and the owner can change it in Settings → School.
function AddressPreview({ name }: { name: string }) {
  const [host, setHost] = useState<string | null>(null);
  const trimmed = name.trim();
  useEffect(() => {
    if (trimmed.length < 3) {
      setHost(null);
      return;
    }
    const timer = setTimeout(() => {
      previewSchoolAddress(trimmed)
        .then((p) => setHost(p.host))
        .catch(() => setHost(null));
    }, 400);
    return () => clearTimeout(timer);
  }, [trimmed]);
  // Reserve the preview line's height from the first render. Returning null
  // until the debounced preview request resolves inserted this paragraph
  // mid-form and shifted every field below it — including the submit
  // button — while the owner (or an e2e click) was already aiming at it.
  // The empty placeholder keeps the layout stable; the text fills in place.
  return (
    <p
      className="-mt-2 min-h-8 text-xs text-muted-foreground"
      data-testid="address-preview"
      aria-hidden={!host}
    >
      {host ? (
        <>
          Your school&apos;s web address will be <span className="font-medium text-foreground">{host}</span>. You can
          change it later in Settings.
        </>
      ) : (
        "\u00a0"
      )}
    </p>
  );
}
