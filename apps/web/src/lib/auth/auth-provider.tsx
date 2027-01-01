"use client";

import { createContext, useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";

import type {
  AuthMeRoleDto,
  BranchesEntitlementDto,
  PlanStatusDto,
  LoginInput,
  MeResponse,
  SchoolMeDto,
  StaffMembershipChoiceDto,
  SignupOwnerInput,
  SignupOwnerUserDto,
  SupportAccessMeDto,
  TotpChallengeInput,
} from "@school-kit/types";

import { AUTH_UNAUTHORIZED_EVENT, ApiError, type UnauthorizedEventDetail } from "../api-client";
import { clearAllScoreDrafts } from "../assessment/score-draft";
import { clearAllSessionDrafts } from "../drafts/session-draft";
import { identify, resetIdentity, track } from "../observability/events";
import {
  loginRequest,
  switchSchoolRequest,
  addSchoolRequest,
  logoutRequest,
  meRequest,
  sessionRequest,
  signupOwnerRequest,
  twoFactorChallengeRequest,
} from "./auth-api";

import {
  UNSAVED_SIGN_OUT_MESSAGE,
  beginAuthForcedNavigation,
  beginConfirmedSignOut,
  hasUnsavedWork,
  parkSessionEndReason,
} from "./session-end-navigation";
import { buildLoginUrl, reasonFromErrorCode } from "./session-end";
import { stripBasePath, withBasePath } from "@/lib/base-path";
import { switchLandingUrl } from "./switch-navigation";

export type AuthStatus = "loading" | "authed" | "guest";

export interface AuthState {
  status: AuthStatus;
  user: SignupOwnerUserDto | null;
  school: SchoolMeDto | null;
  roles: AuthMeRoleDto[];
  permissions: string[];
  supportAccess: SupportAccessMeDto | null;
  // Every school this person belongs to (branches under one administrator).
  memberships: Array<StaffMembershipChoiceDto & { isCurrent: boolean }>;
  // Branches entitlement for the current school: paid plans entitled,
  // free pioneer schools via the operator grant, otherwise not
  // entitled and the Branches box stays hidden.
  branches: BranchesEntitlementDto | null;
  planStatus: PlanStatusDto | null;
}

export interface AuthContextValue extends AuthState {
  // Returns { requiresTwoFactor: true; challengeToken } when 2FA is needed;
  // the caller (LoginForm) is responsible for collecting the TOTP code and
  // calling loginWithChallenge. Returns { requiresTwoFactor: false; roles }
  // when login completes normally — LoginForm needs `roles` synchronously
  // (not by reading useAuth() again right after awaiting this) to pick the
  // post-login redirect target via homeRouteForRoles(), since a closure over
  // this hook's own `roles` would still hold the pre-login (empty) value at
  // that point in the render that captured it.
  login: (
    input: LoginInput,
  ) => Promise<{ requiresTwoFactor: true; challengeToken: string }
    | { requiresTwoFactor: false; passwordUpdateRequired: true; resetToken: string }
    | { requiresTwoFactor: false; requiresSchoolSelection: true; memberships: StaffMembershipChoiceDto[] }
    | { requiresTwoFactor: false; passwordUpdateRequired?: false; roles: AuthMeRoleDto[] }>;
  // Always succeeds or throws (the 2FA challenge endpoint never itself asks
  // for a further challenge) — returns the resolved roles for the same
  // reason `login()` does above.
  loginWithChallenge: (input: TotpChallengeInput) => Promise<AuthMeRoleDto[]>;
  // Switch to another of this person's schools. Needs that school's own
  // password; returns a 2FA challenge when that school has 2FA on (finish
  // with loginWithChallenge, then reload). On a completed switch this
  // reloads the whole app into the other school's dashboard — contexts
  // never merge, and no school-A data may linger in memory.
  switchSchool: (
    schoolCode: string,
    password: string,
  ) => Promise<{ requiresTwoFactor: true; challengeToken: string } | { requiresTwoFactor: false }>;
  // Create another school (branch) under this administrator and move
  // into it (full reload; onboarding for the new school follows).
  addSchool: (schoolName: string, currentPassword: string, password: string) => Promise<void>;
  signup: (input: SignupOwnerInput) => Promise<void>;
  logout: () => Promise<void>;
  // Called by the onboarding flow to keep the auth context's school in sync
  // after each POST /onboarding/:step without a full /auth/me round-trip.
  setSchool: (school: SchoolMeDto) => void;
  // Called after POST /users/me/complete-tour so the first-login tour's
  // "don't show again" state is reflected immediately, no /auth/me re-fetch.
  setUser: (user: SignupOwnerUserDto) => void;
}

const initialState: AuthState = {
  status: "loading",
  user: null,
  school: null,
  roles: [],
  permissions: [],
  supportAccess: null,
  memberships: [],
  branches: null,
  planStatus: null,
};

export const AuthContext = createContext<AuthContextValue | null>(null);

function applyMeToState(me: MeResponse): AuthState {
  return {
    status: "authed",
    user: me.user,
    school: me.school,
    roles: me.roles,
    permissions: me.permissions,
    supportAccess: me.supportAccess ?? null,
    memberships: me.memberships ?? [],
    branches: me.branches ?? null,
    planStatus: me.planStatus ?? null,
  };
}

function guestState(): AuthState {
  return { ...initialState, status: "guest" };
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>(initialState);

  // Cold-boot hydration. GET /api/auth/session says whether a session cookie
  // exists (and moves a pre-switch-over cookie onto the shared domain); then
  // /auth/me, which the browser sends with that cookie, confirms it is still
  // valid and loads user/school/roles. The page never sees the token.
  //
  // If the session cookie is absent or /auth/me rejects, we drop to `guest`
  // quietly — no redirect event, no toast. The auth guard will redirect.
  useEffect(() => {
    let cancelled = false;

    async function hydrate() {
      let hasSession = false;
      try {
        hasSession = await sessionRequest();
      } catch {
        // /api/auth/session unavailable — treat as no session.
      }
      if (!hasSession) {
        if (!cancelled) setState(guestState());
        return;
      }
      try {
        const me = await meRequest();
        if (cancelled) return;
        setState(applyMeToState(me));
        identify(me.user.id, {
          schoolId: me.school.id,
          schoolStatus: me.school.status,
          role: me.roles[0]?.key,
        });
      } catch (error) {
        if (cancelled) return;
        // Keep the reason the API just gave us. This call runs with
        // notifyOnUnauthorized:false, so it never fires the eviction event and
        // never redirects — RequireAuth does that, and it cannot know why on
        // its own. Parking the code here is what stops a deactivated teacher
        // landing on a bare /login after following an ordinary link.
        //
        // Park only. NOT beginAuthForcedNavigation: nothing is navigating, and
        // raising that flag would silence every unsaved-changes guard in the
        // document. Unrecognised codes and network errors park null, so a
        // visitor who simply has no session is still told nothing.
        parkSessionEndReason(
          reasonFromErrorCode(error instanceof ApiError ? error.code : undefined),
        );
        setState(guestState());
      }
    }

    void hydrate();
    return () => {
      cancelled = true;
    };
  }, []);

  // Mid-session 401 handling. When apiFetch sees a 401 on any authed call it
  // dispatches AUTH_UNAUTHORIZED_EVENT with
  // the API's error code. We listen here, drop to guest, and redirect to a
  // login screen that can SAY WHY and REMEMBER WHERE (F-10) — previously
  // this was a bare router.replace("/login"), which is why an expiry and a
  // deliberate sign-out were indistinguishable.
  useEffect(() => {
    const handler = (event: Event) => {
      setState(guestState());

      const code = (event as CustomEvent<UnauthorizedEventDetail | undefined>).detail?.code;
      const reason = reasonFromErrorCode(code);
      // Without the base path: the login page hands `next` to the router.
      const current = `${stripBasePath(window.location.pathname)}${window.location.search}`;
      const target = buildLoginUrl({ reason, next: current });

      // Mark this as an EVICTION before the navigation starts, so the app's
      // beforeunload guards stand down (see session-end-navigation.ts).
      //
      // Without this, `window.location.replace` below fires beforeunload on
      // any dirty page and the browser offers "Leave or Stay" — with the
      // credential already cleared two lines up. "Stay" cancels the
      // navigation and nothing else: the queued guest state still flushes,
      // RequireAuth still unmounts the form, and the user is still ejected,
      // now via a client-side redirect that carries NO reason. Reproduced on
      // the gradebook and the class-subject matrix, 2026-08-28.
      //
      // Standing the guards down does not save the work — nothing here can.
      // It stops the app offering a button that pretends to.
      beginAuthForcedNavigation(reason);

      // FULL-DOCUMENT navigation, for the same reason logout uses one.
      // setState(guestState()) above also makes RequireAuth's guest branch
      // fire, and that branch redirects with reason:null (it cannot know
      // why). With router.replace the two raced and RequireAuth could win —
      // silently discarding the very reason this slice exists to surface.
      // A document replace tears the tree down first, so the reason always
      // survives.
      //
      // It also guarantees no stale authenticated data is left in memory
      // behind the login screen, which router.replace alone does not.
      window.location.replace(withBasePath(target));
    };
    window.addEventListener(AUTH_UNAUTHORIZED_EVENT, handler);
    return () => window.removeEventListener(AUTH_UNAUTHORIZED_EVENT, handler);
  }, []);

  const login = useCallback(
    async (
      input: LoginInput,
    ): Promise<
      { requiresTwoFactor: true; challengeToken: string }
    | { requiresTwoFactor: false; passwordUpdateRequired: true; resetToken: string }
    | { requiresTwoFactor: false; requiresSchoolSelection: true; memberships: StaffMembershipChoiceDto[] }
    | { requiresTwoFactor: false; passwordUpdateRequired?: false; roles: AuthMeRoleDto[] }
    > => {
      const response = await loginRequest(input);

      if (response.requiresTwoFactor) {
        // 2FA challenge: the proxy did NOT set a cookie yet. Return the
        // challenge data so LoginForm can collect the TOTP code and call
        // loginWithChallenge. Auth state stays "loading" until that resolves.
        return response;
      }
      if (response.passwordUpdateRequired) {
        // A password set under the older rules: no session, no cookie. The
        // caller sends the person to choose a new one with this token.
        return { requiresTwoFactor: false, passwordUpdateRequired: true, resetToken: response.resetToken };
      }
      if (response.requiresSchoolSelection) {
        // Several school memberships match: no session until the person
        // explicitly picks a school (login form resubmits with schoolCode).
        return { requiresTwoFactor: false, requiresSchoolSelection: true, memberships: response.memberships };
      }

      // Full session: the proxy set the sk_session cookie, which the /auth/me
      // call below carries to the API.
      const me = await meRequest();
      setState(applyMeToState(me));
      identify(me.user.id, {
        schoolId: me.school.id,
        schoolStatus: me.school.status,
        role: me.roles[0]?.key,
      });
      track("login_completed", {
        schoolId: me.school.id,
        role: me.roles[0]?.key ?? "unknown",
      });
      return { requiresTwoFactor: false, roles: me.roles };
    },
    [],
  );

  const loginWithChallenge = useCallback(async (input: TotpChallengeInput): Promise<AuthMeRoleDto[]> => {
    const response = await twoFactorChallengeRequest(input);
    // The challenge endpoint always returns requiresTwoFactor: false.
    if (response.requiresTwoFactor) {
      throw new Error("Unexpected 2FA response from challenge endpoint.");
    }
    const me = await meRequest();
    setState(applyMeToState(me));
    identify(me.user.id, {
      schoolId: me.school.id,
      schoolStatus: me.school.status,
      role: me.roles[0]?.key,
    });
    track("login_completed", {
      schoolId: me.school.id,
      role: me.roles[0]?.key ?? "unknown",
    });
    return me.roles;
  }, []);

  const switchSchool = useCallback(
    async (
      schoolCode: string,
      password: string,
    ): Promise<{ requiresTwoFactor: true; challengeToken: string } | { requiresTwoFactor: false }> => {
      if (hasUnsavedWork() && !window.confirm(UNSAVED_SIGN_OUT_MESSAGE)) {
        throw new Error("Switch cancelled — unsaved work on this page.");
      }
      const response = await switchSchoolRequest({ schoolCode, password });
      if (response.requiresTwoFactor) return response;
      if (response.passwordUpdateRequired) {
        throw new Error(
          "That school's password needs updating first. Sign out and sign in to that school to set a new one.",
        );
      }
      // Cookie now belongs to the other school and the old session is
      // revoked server-side. Full-document load, same reasoning as
      // logout: nothing from the previous school stays in memory.
      clearAllScoreDrafts();
      clearAllSessionDrafts();
      window.location.replace(switchLandingUrl(schoolCode, window.location.href));
      return { requiresTwoFactor: false };
    },
    [],
  );

  const addSchool = useCallback(
    async (schoolName: string, currentPassword: string, password: string): Promise<void> => {
      if (hasUnsavedWork() && !window.confirm(UNSAVED_SIGN_OUT_MESSAGE)) {
        throw new Error("Cancelled — unsaved work on this page.");
      }
      const created = await addSchoolRequest({ schoolName, currentPassword, password });
      clearAllScoreDrafts();
      clearAllSessionDrafts();
      window.location.replace(switchLandingUrl(created.school.slug, window.location.href));
    },
    [],
  );

  const setSchool = useCallback((school: SchoolMeDto) => {
    setState((prev) => ({ ...prev, school }));
  }, []);

  const setUser = useCallback((user: SignupOwnerUserDto) => {
    setState((prev) => ({ ...prev, user }));
  }, []);

  const signup = useCallback(async (input: SignupOwnerInput) => {
    await signupOwnerRequest(input);
    // The proxy set the sk_session cookie; /auth/me carries it.
    const me = await meRequest();
    setState(applyMeToState(me));
    identify(me.user.id, {
      schoolId: me.school.id,
      schoolStatus: me.school.status,
      role: me.roles[0]?.key,
    });
    track("signup_completed", {
      schoolId: me.school.id,
      schoolStatus: me.school.status,
      role: me.roles[0]?.key ?? "owner",
    });
  }, []);

  const logout = useCallback(async () => {
    // Ask BEFORE the server session is destroyed: once it is gone, the
    // browser's own "leave site?" prompt offers a "Stay" that cannot save.
    // Cancelling here keeps both the session and the unsaved work.
    if (hasUnsavedWork()) {
      if (!window.confirm(UNSAVED_SIGN_OUT_MESSAGE)) return;
      beginConfirmedSignOut();
    }
    try {
      await logoutRequest(); // proxy clears the sk_session cookie
    } catch {
      // Server-side logout failure is non-fatal — clear local state regardless.
    }
    resetIdentity();
    // A sign-out is a decision to leave: unsaved work kept for a FORCED
    // sign-out (gradebook marks in score-draft.ts, lesson plans and the
    // class-subject matrix in drafts/session-draft.ts) is not left behind for
    // the next person at this computer.
    clearAllScoreDrafts();
    clearAllSessionDrafts();
    setState(guestState());
    // FULL-DOCUMENT navigation, not router.replace.
    //
    // Two reasons, and the first is a bug this fixes. Setting guest state
    // also makes RequireAuth's guest branch fire, and that branch now
    // appends `?next=<current path>` — so a deliberate sign-out raced with
    // it and could land on /login?next=/dashboard, which is exactly what a
    // sign-out must NOT carry (see session-end.ts: returning you to where
    // you were is a courtesy for an interruption, not for a decision to
    // leave). A document replace tears the React tree down before that
    // effect can run, so the bare /login always wins.
    //
    // Second, it takes the authenticated URL out of the history stack, so
    // Back cannot return to it — the same shared-device reasoning as the
    // guardian portal's SignOutButton, which uses this for both reasons.
    window.location.replace(withBasePath("/login"));
  }, []);

  return (
    <AuthContext.Provider
      value={{ ...state, login, loginWithChallenge, switchSchool, addSchool, signup, logout, setSchool, setUser }}
    >
      {children}
    </AuthContext.Provider>
  );
}
