import type { INestApplication } from "@nestjs/common";
import type { CorsOptions } from "@nestjs/common/interfaces/external/cors-options.interface";

import { isSchoolAddressOrigin } from "./school-origin";

/**
 * The API's CORS policy, extracted from main.ts so transport regression tests
 * (staff-idempotency-transport.spec.ts) exercise the exact production
 * configuration instead of a copy that can drift.
 *
 * CORS: the web app at :3001 and (Phase 4) the portal app at :3002 both call
 * this API at :4000, so the browser issues a cross-origin preflight before
 * any non-GET request. We allow an explicit origin list (not "*") because
 * permissive CORS + bearer tokens is a pattern attackers like. Override
 * CORS_ORIGIN / CORS_ORIGIN_PORTAL in prod to point at the real origins.
 * CORS_ORIGIN_PORTAL is optional — filter(Boolean) means a deploy without it
 * configured yet (e.g. before Phase 4 slice 1 ships) doesn't break the
 * existing web origin.
 *
 * Credentials (the sk_session cookie) are allowed for the staff web app's
 * origin and the schools' own addresses, where the staff area is served too
 * (docs/modules/school-hosted-apps.md). The portal and the exam app never
 * send it and must not be able to read a response made with it; the guard
 * enforces the same rule from its side, and ties a school address to its own
 * school's sessions (common/auth/staff-session-token.ts).
 *
 * `Idempotency-Key` is an allowed request header: staff confirm routes
 * (roles, suspend, reactivate, sessions/revoke) accept it, and a browser on
 * an approved origin must be able to send it cross-origin. A same-origin
 * preview proxy in front of the API must forward it unchanged (contract:
 * docs/modules/staff-management-v2-api-contract.md §2).
 */
export function configureCors(app: INestApplication, env: NodeJS.ProcessEnv = process.env): string[] {
  const corsOrigin = env.CORS_ORIGIN ?? "http://localhost:3001";
  const corsOriginPortal = env.CORS_ORIGIN_PORTAL ?? "http://localhost:3002";
  // Online exams (CBT2): the lab app at cbt.schoolkit.ng calls the public
  // delivery routes straight from the browser, signing answers in the
  // X-CBT-Signature header (docs/modules/cbt.md D9).
  const corsOriginCbt = env.CORS_ORIGIN_CBT ?? "http://localhost:3003";
  const corsOrigins = [corsOrigin, corsOriginPortal, corsOriginCbt].filter(Boolean);

  app.enableCors((req: { headers: { origin?: string } }, callback: (err: Error | null, options: CorsOptions) => void) => {
    const origin = req.headers.origin;
    // A school's own address ("<code>.schoolkit.ng") may call the API too
    // (common/school-origin.ts).
    const schoolOrigin = isSchoolAddressOrigin(origin, env.SCHOOL_ADDRESS_DOMAIN);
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

  return corsOrigins;
}
