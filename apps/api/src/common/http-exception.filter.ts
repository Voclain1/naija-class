import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from "@nestjs/common";
import { BaseError, ValidationError } from "@school-kit/types";
import type { Request, Response } from "express";

import { Sentry } from "../observability/sentry";
import { captureServerEvent } from "../observability/posthog";
import { issueShapes, validationFailureMonitor } from "../observability/validation-failure-monitor";

// Global error filter. Three branches:
//   1. BaseError subclass → use its httpStatus + code + message + details
//   2. NestJS HttpException → preserve its status; coerce its body shape into
//      our { error: { code, message } } envelope
//   3. Anything else → 500 INTERNAL_ERROR; full stack logged, generic body
//
// Never leak stack traces, internal error messages, or DB errors to the
// client. The exception body on the wire is always the same shape, always
// safe to render in the UI.
@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();

    if (exception instanceof BaseError) {
      // A 429 that knows when it ends says so in the standard header too
      // (login lockout, 2026-10-02), so clients and proxies need not parse
      // the body to back off.
      const retryAfter = (exception.details as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds;
      if (exception.httpStatus === 429 && typeof retryAfter === "number") {
        res.setHeader("Retry-After", String(retryAfter));
      }
      // A single validation failure is not an incident, so none is captured
      // here. Repeats of one failure on one route are: the monitor counts
      // them and raises one Sentry warning when a form keeps rejecting people
      // (it reads only the route template and issue paths, never the body).
      if (exception instanceof ValidationError) {
        const route = routeTemplate(req);
        validationFailureMonitor.record({
          method: req.method,
          route,
          errorCode: exception.code,
          details: exception.details,
        });
        // Every rejection, for product analytics (PostHog), keyed to the
        // signed-in user so a funnel can show who was rejected and whether
        // they went on. Same shapes as the monitor: no body, ids or messages.
        const shapes = issueShapes(exception.details);
        const user = (req as Request & { user?: { userId?: string; schoolId?: string } }).user;
        captureServerEvent({
          event: "validation_rejected",
          distinctId: user?.userId ?? "anonymous",
          properties: {
            route: `${req.method} ${route}`,
            error_code: exception.code,
            issue_paths: shapes.map((s) => s.path),
            issue_codes: shapes.map((s) => s.code),
            school_id: user?.schoolId ?? null,
          },
        });
      }
      res.status(exception.httpStatus).json({ error: exception.toBody() });
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const resp = exception.getResponse();
      const message = typeof resp === "string" ? resp : (resp as { message?: string }).message ?? exception.message;
      res.status(status).json({
        error: {
          code: defaultCodeForStatus(status),
          message,
        },
      });
      return;
    }

    // Express's body parser rejects an oversize or unparsable body with a plain
    // Error carrying `type: "entity.too.large"` / "entity.parse.failed" and a
    // 4xx `status` — not an HttpException. It used to fall through to a 500
    // (measured 2026-12-06: a 327 kB exam sync batch), which told a lab machine
    // the SERVICE had failed, flooded Sentry, and made it retry the same body
    // for ever. It is the caller's fault, so say so.
    const parsed = exception as { type?: unknown; status?: unknown };
    if (typeof parsed.type === "string" && parsed.type.startsWith("entity.") && parsed.status === 413) {
      res.status(413).json({ error: { code: "PAYLOAD_TOO_LARGE", message: "That request is too large." } });
      return;
    }
    if (typeof parsed.type === "string" && parsed.type.startsWith("entity.") && parsed.status === 400) {
      res.status(400).json({ error: { code: "BAD_REQUEST", message: "That request could not be read." } });
      return;
    }

    // Unknown error — log everything, return nothing useful to the caller.
    // BaseError and HttpException return above without reaching here, so by
    // construction every exception captured to Sentry is an unexpected one.
    // Sending modelled 4xx errors would flood the dashboard with normal
    // validation / not-found noise; we want only what genuinely surprised us.
    // captureException is a documented no-op when SENTRY_DSN_API is unset.
    // The route template, not the URL: paths and query strings can carry an
    // unsubscribe token and a parent's email, or an admissions tracking token.
    const route = routeTemplate(req);
    Sentry.captureException(exception, {
      extra: {
        method: req.method,
        route,
      },
    });
    this.logger.error(
      `Unhandled exception on ${req.method} ${route}`,
      exception instanceof Error ? exception.stack : String(exception),
    );
    res.status(500).json({
      error: {
        code: "INTERNAL_ERROR",
        message: "An unexpected error occurred. Please try again.",
      },
    });
  }
}

// The matched route's template ("/api/v1/students/:id"), never the URL itself,
// which carries ids and query strings. A request that matched no route has
// no template, and a validation failure there is not a form anyone uses.
function routeTemplate(req: Request): string {
  const path = (req.route as { path?: unknown } | undefined)?.path;
  return typeof path === "string" ? `${req.baseUrl ?? ""}${path}` : "(unmatched)";
}

function defaultCodeForStatus(status: number): string {
  switch (status) {
    case 400:
      return "BAD_REQUEST";
    case 401:
      return "UNAUTHORIZED";
    case 403:
      return "FORBIDDEN";
    case 404:
      return "NOT_FOUND";
    case 409:
      return "CONFLICT";
    case 429:
      return "RATE_LIMITED";
    default:
      return status >= 500 ? "INTERNAL_ERROR" : "ERROR";
  }
}
