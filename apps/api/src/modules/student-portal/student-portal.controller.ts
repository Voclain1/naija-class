import { Body, Controller, Get, HttpCode, Ip, Param, Post, Req, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import {
  resultPinUnlockSchema,
  type ResultPinUnlockInput,
  acceptStudentInvitationSchema,
  studentLoginSchema,
  type AcceptStudentInvitationInput,
  type AcceptStudentInvitationResponse,
  type PublicStudentInvitationDto,
  type StudentLoginInput,
  type StudentLoginResponse,
  type PortalInvoiceListResponse,
  type StudentAttendanceResponse,
  type StudentMeResponse,
  type ReleasedResultDetailDto,
  type ReleasedResultListResponse,
} from "@school-kit/types";
import type { Request } from "express";

import { ZodValidationPipe } from "../../common/zod-validation.pipe";
import { CurrentStudent } from "../../common/auth/current-student.decorator";
import { StudentAuthGuard } from "../../common/auth/student-auth.guard";
import type { StudentAuthContext } from "../../common/auth/student-auth-context";
import { StudentPortalService } from "./student-portal.service";

// Phase 6 / Slice 3 — the student-facing surface.
//
// Called DIRECTLY by apps/mobile with `Authorization: Bearer` and no proxy
// (ADR-002). Unlike apps/portal there is no Next.js server-side hop here:
// there is no cookie to protect, and CORS is a browser concept that does not
// apply to a native runtime.
//
// THREE PUBLIC endpoints (login + the two invitation endpoints) — none of
// them can have a session yet by definition; the credentials or the token are
// themselves the authorization. Same precedent as PortalAuthController.
@Controller("student-portal")
export class StudentPortalController {
  constructor(private readonly service: StudentPortalService) {}

  // TIGHTER than staff and guardian login (both 10/min), deliberately.
  // A student's username space is enumerable by construction — admission
  // numbers are sequential, school slugs are public (phase-6.md §14.2) — so
  // this endpoint carries brute-force risk the other two do not. The 5/min
  // is per address+account (client-ip-throttler.guard.ts) so a lab or class
  // signing in together from one address is not one shared bucket; guessing
  // one child's password is still capped at 5/min from an address, the
  // login lockout caps the account across addresses, and the 600/min
  // per-address ceiling bounds sweeping admission numbers from one address
  // (sized for a 500-machine lab signing in within a minute).
  @Post("login")
  @HttpCode(200)
  @Throttle({ default: { ttl: 60000, limit: 5 }, ip: { ttl: 60000, limit: 600 } })
  async login(
    @Body(new ZodValidationPipe(studentLoginSchema)) dto: StudentLoginInput,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<StudentLoginResponse> {
    return this.service.login(dto, { ipAddress: ip, userAgent: req.header("user-agent") ?? null });
  }

  @Get("invitations/:token")
  @Throttle({ default: { ttl: 60000, limit: 30 } })
  async getInvitation(@Param("token") token: string): Promise<PublicStudentInvitationDto> {
    return this.service.getInvitation(token);
  }

  @Post("invitations/:token/accept")
  @HttpCode(200)
  @Throttle({ default: { ttl: 60000, limit: 20 } })
  async acceptInvitation(
    @Param("token") token: string,
    @Body(new ZodValidationPipe(acceptStudentInvitationSchema)) dto: AcceptStudentInvitationInput,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<AcceptStudentInvitationResponse> {
    return this.service.acceptInvitation(token, dto, {
      ipAddress: ip,
      userAgent: req.header("user-agent") ?? null,
    });
  }

  // There is deliberately NO /student-portal/students/:id. Every student
  // route hangs off /me, so "can this student see this row?" is a question
  // the URL shape makes unaskable rather than one answered correctly at
  // several call sites.
  @Get("me")
  @UseGuards(StudentAuthGuard)
  async me(@CurrentStudent() ctx: StudentAuthContext): Promise<StudentMeResponse> {
    return this.service.me(ctx);
  }

  // Results hang off /me for the reason stated above — the student id comes
  // from the session, never from the URL, so "whose results are these?" is
  // not a question this route can get wrong.
  //
  // Both handlers delegate to ReleasedResultsService, which is also what the
  // guardian portal calls. That shared call is the whole mechanism behind
  // "nothing is shown to the student earlier than to the guardian" (D28) —
  // see released-results.service.ts for why it is one function and not two
  // endpoints that filter alike.
  @Get("me/results")
  @UseGuards(StudentAuthGuard)
  async results(@CurrentStudent() ctx: StudentAuthContext): Promise<ReleasedResultListResponse> {
    return this.service.listResults(ctx);
  }

  @Get("me/results/:termId")
  @UseGuards(StudentAuthGuard)
  async result(
    @CurrentStudent() ctx: StudentAuthContext,
    @Param("termId") termId: string,
  ): Promise<ReleasedResultDetailDto> {
    return this.service.getResult(ctx, termId);
  }

  // Phase 8c / CP6b (D54) — redeem a result PIN on a locked term. Throttled
  // per IP on top of the per-student lockout in the service.
  @Post("me/results/:termId/unlock")
  @HttpCode(200)
  @UseGuards(StudentAuthGuard)
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  async unlockResult(
    @CurrentStudent() ctx: StudentAuthContext,
    @Param("termId") termId: string,
    @Body(new ZodValidationPipe(resultPinUnlockSchema)) dto: ResultPinUnlockInput,
    @Ip() ip: string,
  ): Promise<ReleasedResultDetailDto> {
    return this.service.unlockResult(ctx, termId, dto.pin, { ipAddress: ip });
  }

  // GET /student-portal/me/attendance — own attendance, by term.
  // No parameters at all: the session names the student, and there is nothing
  // else to ask for.
  @Get("me/attendance")
  @UseGuards(StudentAuthGuard)
  async attendance(
    @CurrentStudent() ctx: StudentAuthContext,
  ): Promise<StudentAttendanceResponse> {
    return this.service.listAttendance(ctx);
  }

  // GET /student-portal/me/fees — own invoices, read only. No pay route here
  // by design; see the service method.
  @Get("me/fees")
  @UseGuards(StudentAuthGuard)
  async fees(
    @CurrentStudent() ctx: StudentAuthContext,
  ): Promise<PortalInvoiceListResponse> {
    return this.service.listFees(ctx);
  }

  @Post("logout")
  @HttpCode(204)
  @UseGuards(StudentAuthGuard)
  async logout(@CurrentStudent() ctx: StudentAuthContext): Promise<void> {
    return this.service.logout(ctx);
  }
}
