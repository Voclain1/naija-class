import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Ip,
  Param,
  Post,
  Req,
  UseGuards,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import {
  forgotPasswordSchema,
  loginSchema,
  resetPasswordSchema,
  webHandoffExchangeSchema,
  webHandoffSchema,
  signupOwnerSchema,
  totpChallengeSchema,
  totpConfirmSchema,
  totpDisableSchema,
  type ForgotPasswordInput,
  type ForgotPasswordResponse,
  type LoginInput,
  type LoginResponse,
  staffMobileChallengeSchema,
  staffMobileLoginSchema,
  switchSchoolSchema,
  addSchoolSchema,
  type StaffMobileChallengeInput,
  type StaffMobileLoginInput,
  type StaffSessionListResponse,
  type SwitchSchoolInput,
  type SwitchSchoolResponse,
  type AddSchoolInput,
  type MeResponse,
  type ResetPasswordInput,
  type WebHandoffExchangeInput,
  type WebHandoffInput,
  type WebHandoffResponse,
  type ResetPasswordResponse,
  type SignupOwnerInput,
  type SignupOwnerResponse,
  type TotpChallengeInput,
  type TotpConfirmInput,
  type TotpDisableInput,
  type TotpSetupResponseDto,
  type TotpStatusDto,
} from "@school-kit/types";
import type { Request } from "express";

import type { AuthContext } from "../../common/auth/auth-context";
import { AuthGuard } from "../../common/auth/auth.guard";
import { CurrentUser } from "../../common/auth/current-user.decorator";
import { Permissions } from "../../common/auth/permissions.decorator";
import { PermissionsGuard } from "../../common/auth/permissions.guard";
import { RateLimitByEmailGuard } from "../../common/guards/rate-limit-by-email.guard";
import { ZodValidationPipe } from "../../common/zod-validation.pipe";
import { AuthService } from "./auth.service";
import { WebHandoffService } from "./web-handoff.service";

@Controller("auth")
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly webHandoffService: WebHandoffService,
  ) {}

  // Public endpoint — no auth guard. Creates the school + owner user + owner
  // role grant + session in one shot. Response carries the bearer token in
  // the body; the client stores it server-side (HTTP-only cookie set by the
  // web app's Next.js handler) and sends it back as `Authorization: Bearer`.
  @Post("signup-owner")
  @HttpCode(201)
  async signupOwner(
    @Body(new ZodValidationPipe(signupOwnerSchema)) dto: SignupOwnerInput,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<SignupOwnerResponse> {
    return this.authService.signupOwner(dto, {
      ipAddress: ip,
      userAgent: req.header("user-agent") ?? null,
    });
  }

  // Public endpoint. 200 (not 201) — no resource is created from the
  // caller's perspective; this is authentication, not registration.
  // Rate limits: 10 req/min per address+account (the throttler keys
  // pre-auth credential routes that way — client-ip-throttler.guard.ts — so
  // a 150-staff school behind one NAT does not share a single 10/min login
  // bucket, while guessing one account stays capped), a 600/min per-address
  // ceiling bounding cross-account guessing from one address, and
  // 20 req/15min per-email (RateLimitByEmailGuard, applied here).
  @Post("login")
  @HttpCode(200)
  @Throttle({ default: { ttl: 60000, limit: 10 }, ip: { ttl: 60000, limit: 600 } })
  @UseGuards(RateLimitByEmailGuard)
  async login(
    @Body(new ZodValidationPipe(loginSchema)) dto: LoginInput,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<LoginResponse> {
    return this.authService.login(dto, {
      ipAddress: ip,
      userAgent: req.header("user-agent") ?? null,
    });
  }

  @Post("mobile/login")
  @HttpCode(200)
  // Same address+account keying and per-address ceiling as POST /auth/login.
  @Throttle({ default: { ttl: 60000, limit: 10 }, ip: { ttl: 60000, limit: 600 } })
  @UseGuards(RateLimitByEmailGuard)
  async mobileLogin(
    @Body(new ZodValidationPipe(staffMobileLoginSchema)) dto: StaffMobileLoginInput,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<LoginResponse> {
    return this.authService.mobileLogin(dto, { ipAddress: ip, userAgent: req.header("user-agent") ?? null });
  }

  @Post("mobile/2fa/challenge")
  @HttpCode(200)
  // 5 per 5 minutes per address+challenge-token (see the web challenge
  // below), under the same per-address ceiling as login.
  @Throttle({ default: { ttl: 300_000, limit: 5 }, ip: { ttl: 60000, limit: 600 } })
  async mobileTwoFactorChallenge(
    @Body(new ZodValidationPipe(staffMobileChallengeSchema)) dto: StaffMobileChallengeInput,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<LoginResponse> {
    return this.authService.mobileLoginWithChallenge(dto, { ipAddress: ip, userAgent: req.header("user-agent") ?? null });
  }

  // Public endpoint. 200 always, regardless of whether the email matched an
  // account — the response is deliberately identical either way (see
  // AuthService.forgotPassword's own comment). Throttle is deliberately
  // tighter than login's (5/min vs 10/min): unlike a wrong-password guess,
  // every hit here that matches a real account sends an email, so this
  // endpoint is the one an attacker could otherwise use to spam a victim's
  // inbox. RateLimitByEmailGuard adds the same per-email 20/15min cap login
  // uses, since it reads generically off `body.email`.
  @Post("forgot-password")
  @HttpCode(200)
  // 5/min per address+account; the lower per-address ceiling (300/min)
  // bounds inbox-spam volume across accounts from one address.
  @Throttle({ default: { ttl: 60000, limit: 5 }, ip: { ttl: 60000, limit: 300 } })
  @UseGuards(RateLimitByEmailGuard)
  async forgotPassword(
    @Body(new ZodValidationPipe(forgotPasswordSchema)) dto: ForgotPasswordInput,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<ForgotPasswordResponse> {
    return this.authService.forgotPassword(dto, {
      ipAddress: ip,
      userAgent: req.header("user-agent") ?? null,
    });
  }

  // Opening the website from the app, already signed in
  // (docs/modules/web-handoff-signin.md).
  //
  // Minting is AUTHENTICATED and throttled: it is the app asking, on behalf
  // of the session it already holds.
  @Post("web-handoff")
  @HttpCode(201)
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  @UseGuards(AuthGuard)
  async webHandoff(
    @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(webHandoffSchema)) dto: WebHandoffInput,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<WebHandoffResponse> {
    return this.webHandoffService.mint(authCtx, dto, {
      ipAddress: ip,
      userAgent: req.header("user-agent") ?? null,
    });
  }

  // PUBLIC: the browser has the token and nothing else. Same 20/min cap as
  // reset-password, for the same reason — the 32-byte token space makes
  // brute force irrelevant; this caps abuse volume.
  @Post("web-handoff/exchange")
  @HttpCode(200)
  @Throttle({ default: { ttl: 60000, limit: 20 } })
  async webHandoffExchange(
    @Body(new ZodValidationPipe(webHandoffExchangeSchema)) dto: WebHandoffExchangeInput,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<{ token: string }> {
    const { token } = await this.webHandoffService.exchange(dto.token, {
      ipAddress: ip,
      userAgent: req.header("user-agent") ?? null,
    });
    return { token };
  }

  // Public endpoint. Throttle mirrors the invitation-accept endpoint's
  // 20/min per-IP limit (CLAUDE.md's rate-limit note) — the 32-byte random
  // token space makes brute-forcing the token itself low-risk; this limit
  // purely caps abuse volume.
  @Post("reset-password")
  @HttpCode(200)
  @Throttle({ default: { ttl: 60000, limit: 20 } })
  async resetPassword(
    @Body(new ZodValidationPipe(resetPasswordSchema)) dto: ResetPasswordInput,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<ResetPasswordResponse> {
    return this.authService.resetPassword(dto, {
      ipAddress: ip,
      userAgent: req.header("user-agent") ?? null,
    });
  }

  // Authenticated. Switch to another school this person belongs to
  // (branches are separate schools under one administrator). Requires the
  // target school's own password; throttled like login because it checks
  // a password. On success the response carries the new session token and
  // the web proxy swaps the cookie; the old school's session is revoked.
  @Post("switch-school")
  @HttpCode(200)
  @Throttle({ default: { ttl: 60000, limit: 10 }, ip: { ttl: 60000, limit: 600 } })
  @UseGuards(AuthGuard)
  async switchSchool(
    @CurrentUser() user: AuthContext,
    @Body(new ZodValidationPipe(switchSchoolSchema)) dto: SwitchSchoolInput,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<SwitchSchoolResponse> {
    return this.authService.switchSchool(user, dto, {
      ipAddress: ip,
      userAgent: req.header("user-agent") ?? null,
    });
  }

  // Authenticated, owner-only. Create another school (branch) under the
  // same administrator and move this device into it.
  @Post("add-school")
  @HttpCode(201)
  @Throttle({ default: { ttl: 60000, limit: 5 }, ip: { ttl: 60000, limit: 600 } })
  @UseGuards(AuthGuard)
  async addSchool(
    @CurrentUser() user: AuthContext,
    @Body(new ZodValidationPipe(addSchoolSchema)) dto: AddSchoolInput,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<SignupOwnerResponse> {
    return this.authService.addSchool(user, dto, {
      ipAddress: ip,
      userAgent: req.header("user-agent") ?? null,
    });
  }

  // Authenticated. Deletes the current session row and writes an audit
  // entry. 204 because there is no response body the client cares about.
  @Post("logout")
  @UseGuards(AuthGuard)
  @HttpCode(204)
  async logout(
    @CurrentUser() user: AuthContext,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<void> {
    await this.authService.logout(user, {
      ipAddress: ip,
      userAgent: req.header("user-agent") ?? null,
    });
  }

  // Authenticated. Returns the current user, their school, and flattened
  // role + permission set. The client uses this to hydrate auth state after
  // a page reload — it's the canonical "am I logged in, and as whom?" call.
  @Get("me")
  @UseGuards(AuthGuard)
  async me(@CurrentUser() user: AuthContext): Promise<MeResponse> {
    return this.authService.getMe(user);
  }

  @Get("sessions")
  @UseGuards(AuthGuard)
  async sessions(@CurrentUser() user: AuthContext): Promise<StaffSessionListResponse> {
    return this.authService.listSessions(user);
  }

  @Delete("sessions/:sessionId")
  @UseGuards(AuthGuard)
  @HttpCode(204)
  async revokeSession(
    @CurrentUser() user: AuthContext,
    @Param("sessionId") sessionId: string,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<void> {
    await this.authService.revokeSession(user, sessionId, { ipAddress: ip, userAgent: req.header("user-agent") ?? null });
  }

  // Returns whether 2FA is currently enabled for the authenticated user.
  // admin can read another owner's status via owner UI; both need auth.2fa.read.
  @Get("2fa/status")
  @UseGuards(AuthGuard, PermissionsGuard)
  @Permissions("auth.2fa.read")
  async twoFactorStatus(@CurrentUser() user: AuthContext): Promise<TotpStatusDto> {
    return this.authService.getTwoFactorStatus(user.userId, user.schoolId);
  }

  // Owner-only. Generates a fresh TOTP secret stored as totp_pending_secret.
  // 2FA is NOT yet active — the owner must confirm with a code first.
  @Post("2fa/setup")
  @UseGuards(AuthGuard, PermissionsGuard)
  @Permissions("auth.2fa.manage")
  async twoFactorSetup(@CurrentUser() user: AuthContext): Promise<TotpSetupResponseDto> {
    return this.authService.setupTwoFactor(user.userId, user.schoolId);
  }

  // Owner-only. Verifies the first code from the authenticator app and
  // activates 2FA. Clears totp_pending_secret on success.
  @Post("2fa/confirm")
  @HttpCode(204)
  @UseGuards(AuthGuard, PermissionsGuard)
  @Permissions("auth.2fa.manage")
  async twoFactorConfirm(
    @CurrentUser() user: AuthContext,
    @Body(new ZodValidationPipe(totpConfirmSchema)) dto: TotpConfirmInput,
  ): Promise<void> {
    await this.authService.confirmTwoFactor(user.userId, user.schoolId, dto);
  }

  // Owner-only. Disables 2FA after verifying the owner's current password.
  // Defence-in-depth: a stolen session cannot silently remove the second factor.
  @Delete("2fa")
  @HttpCode(204)
  @UseGuards(AuthGuard, PermissionsGuard)
  @Permissions("auth.2fa.manage")
  async twoFactorDisable(
    @CurrentUser() user: AuthContext,
    @Body(new ZodValidationPipe(totpDisableSchema)) dto: TotpDisableInput,
  ): Promise<void> {
    await this.authService.disableTwoFactor(user.userId, user.schoolId, dto);
  }

  // Public — no AuthGuard. Consumes the one-time challenge token issued by
  // POST /auth/login (when totp_enabled) and a live TOTP code. On success
  // issues a normal session (same response shape as a non-2FA login).
  // Throttle: 5 req / 5min per address+challenge-token — tighter than the
  // login throttle because the token is already rate-limited by the login
  // endpoint that issued it; this limit purely caps code-guess attempts
  // against one half-finished sign-in, without making a staff room of 2FA
  // users share one bucket. The `ip` ceiling bounds invented tokens.
  @Post("2fa/challenge")
  @HttpCode(200)
  @Throttle({ default: { ttl: 300_000, limit: 5 }, ip: { ttl: 60000, limit: 600 } })
  async twoFactorChallenge(
    @Body(new ZodValidationPipe(totpChallengeSchema)) dto: TotpChallengeInput,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<LoginResponse> {
    return this.authService.loginWithChallenge(dto, {
      ipAddress: ip,
      userAgent: req.header("user-agent") ?? null,
    });
  }
}
