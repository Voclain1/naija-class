import "reflect-metadata";
// Sentry must initialise before NestFactory.create — its OpenTelemetry-based
// instrumentation patches import hooks, and the patching only catches code
// loaded after init runs. A blank SENTRY_DSN_API makes init a no-op.
import { shutdownPostHog } from "./observability/posthog";
import { initSentry } from "./observability/sentry";
initSentry();

import { NestFactory } from "@nestjs/core";
import { Logger } from "@nestjs/common";
import type { CorsOptions } from "@nestjs/common/interfaces/external/cors-options.interface";
import { rootModuleFor } from "./root-module";
import { isSchoolAddressOrigin } from "./common/school-origin";

async function bootstrap() {
  // rawBody: true makes req.rawBody (Buffer) available alongside the parsed
  // req.body. Required for Paystack webhook signature verification — Paystack
  // computes HMAC-SHA512 over the raw bytes before JSON parsing occurs.
  // NestJS 10 populates both; existing ZodValidationPipe / body-reading
  // middleware is unaffected.
  const app = await NestFactory.create(rootModuleFor(process.env.API_MODE), { rawBody: true });
  app.setGlobalPrefix("api/v1");

  // CORS: the web app at :3001 and (Phase 4) the portal app at :3002 both
  // call this API at :4000, so the browser issues a cross-origin preflight
  // before any non-GET request. We allow an explicit origin list (not "*")
  // because permissive CORS + bearer tokens is a pattern attackers like.
  // credentials: false because auth is `Authorization: Bearer <token>` — no
  // cookies cross this API boundary from either frontend (the portal's own
  // session cookie, phase-4.md D5, is set by apps/portal's own Next.js
  // routes on portal.schoolkit.ng, never sent to or read by this API).
  // Override CORS_ORIGIN / CORS_ORIGIN_PORTAL in prod to point at the real
  // origins. CORS_ORIGIN_PORTAL is optional — filter(Boolean) means a
  // deploy without it configured yet (e.g. before Phase 4 slice 1 ships)
  // doesn't break the existing web origin.
  const corsOrigin = process.env.CORS_ORIGIN ?? "http://localhost:3001";
  const corsOriginPortal = process.env.CORS_ORIGIN_PORTAL ?? "http://localhost:3002";
  // Online exams (CBT2): the lab app at cbt.schoolkit.ng calls the public
  // delivery routes straight from the browser, signing answers in the
  // X-CBT-Signature header (docs/modules/cbt.md D9).
  const corsOriginCbt = process.env.CORS_ORIGIN_CBT ?? "http://localhost:3003";
  const corsOrigins = [corsOrigin, corsOriginPortal, corsOriginCbt].filter(Boolean);
  // Credentials (the sk_session cookie) are allowed for the staff web app's
  // origin and the schools' own addresses, where the staff area is served too
  // (docs/modules/school-hosted-apps.md). The portal and the exam app never
  // send it and must not be able to read a response made with it; the guard
  // enforces the same rule from its side, and ties a school address to its
  // own school's sessions (common/auth/staff-session-token.ts).
  app.enableCors((req: { headers: { origin?: string } }, callback: (err: Error | null, options: CorsOptions) => void) => {
    const origin = req.headers.origin;
    // A school's own address ("<code>.schoolkit.ng") may call the API too
    // (common/school-origin.ts).
    const schoolOrigin = isSchoolAddressOrigin(origin, process.env.SCHOOL_ADDRESS_DOMAIN);
    callback(null, {
      origin: schoolOrigin && origin ? [...corsOrigins, origin] : corsOrigins,
      methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
      allowedHeaders: ["Content-Type", "Authorization", "X-CBT-Signature", "Idempotency-Key"],
      // A cross-origin page can read only the response headers listed here.
      // Without it every file download (report exports, import reports) lost
      // the file name the API chose and fell back to the page's default.
      exposedHeaders: ["Content-Disposition"],
      credentials: origin !== undefined && (origin === corsOrigin || schoolOrigin),
    });
  });

  const port = Number(process.env.API_PORT ?? 4000);
  await app.listen(port);

  // Flush server-side analytics before a Fly machine stops, so the last few
  // seconds of events are not dropped. A no-op when POSTHOG_API_KEY is unset.
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      void shutdownPostHog().finally(() => process.exit(0));
    });
  }

  Logger.log(
    `School Kit ${process.env.API_MODE === "cbt-delivery" ? "exam delivery service" : "API"} listening on http://localhost:${port}`,
    "Bootstrap",
  );
  Logger.log(`CORS enabled for origins: ${corsOrigins.join(", ")}`, "Bootstrap");
}

void bootstrap();
