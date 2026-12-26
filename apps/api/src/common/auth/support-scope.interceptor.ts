import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from "@nestjs/common";
import type { Request } from "express";
import { Observable, from, switchMap, tap } from "rxjs";
import { withTenant } from "@school-kit/db";
import { ForbiddenError } from "@school-kit/types";
import type { AuthContext } from "./auth-context";
import { supportRouteAllowed } from "./support-access";

// Runs after guards (interceptors do), so req.user is resolved. A support
// session is deny-by-default: only SUPPORT_SETUP_ROUTES pass. Every support
// action (allowed or refused) writes a tenant audit row.
@Injectable()
export class SupportScopeInterceptor implements NestInterceptor {
  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = ctx.switchToHttp().getRequest<Request & { user?: AuthContext }>();
    const support = req.user?.support;
    if (!support || !req.user) return next.handle();
    const { schoolId, userId } = req.user;
    const allowed = supportRouteAllowed(req.method, req.path ?? req.url);
    const audit = (outcome: string) => withTenant(schoolId, (db) => db.auditLog.create({
      data: { schoolId, userId, action: "platform_support.action", entityType: "platform_support_session", entityId: support.supportSessionId, metadata: { method: req.method, path: (req.path ?? req.url).split("?")[0], outcome } },
    })).catch(() => undefined);
    if (!allowed) {
      return from(audit("refused")).pipe(switchMap(() => { throw new ForbiddenError("Support access is setup-only; this area is outside its scope."); }));
    }
    return next.handle().pipe(tap({ next: () => void audit("allowed"), error: () => void audit("error") }));
  }
}
