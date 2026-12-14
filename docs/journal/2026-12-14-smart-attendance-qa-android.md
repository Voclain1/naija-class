# 2026-12-14 — Smart Attendance Android QA build configuration

Isolated QA branch `qa/smart-attendance-android`, created from the Smart
Attendance frontend candidate `6ccabb595c2e2cc4c7d59f18b2ab2b779c96960e`
(PR #621 head). This branch is for device QA only: it is not merged into the
frontend, backend or `main`, and it does not activate Smart Attendance.

Maintainer-approved configuration:

- App name: **SchoolKit QA**
- Android package: **`ng.schoolkit.qa`** — installs side-by-side with the
  production `ng.schoolkit.app`, which is preserved untouched.
- EAS profile: **`qa`** — internal distribution, Android `apk` build type.
- API: `https://api.schoolkit.ng/api/v1` (via `EXPO_PUBLIC_API_URL` in the
  `qa` profile, the same mechanism as `preview`/`production`), web handoff
  `https://app.schoolkit.ng`.

Notes and deliberate trade-offs:

- `android.googleServicesFile` is removed on this branch. The committed
  `google-services.json` only contains a Firebase client for
  `ng.schoolkit.app`; the Google Services Gradle plugin fails the build when
  no client matches the application id. Push notifications therefore do not
  work in the QA build until a `ng.schoolkit.qa` client is added to the
  Firebase project and the file regenerated.
- The URL scheme stays `schoolkit`. The Paystack return address
  (`APP_PAYMENT_RETURN_URL`) is built from it, so changing the scheme would
  break checkout hand-back. With both apps installed, `schoolkit://` links
  may show an Android app chooser.
- iOS bundle identifier, Expo slug/owner and EAS project id are unchanged;
  this branch produces an Android internal APK only. EAS will need Android
  signing credentials for the new `ng.schoolkit.qa` application id on first
  build (EAS-managed keystore generation, or maintainer confirmation in the
  credentials prompt).
- `.github/workflows/mobile-build.yml` is unchanged: the GitHub App used for
  this branch cannot write workflow files (403), so `qa` is not a dispatch
  choice yet. Until a maintainer adds it, build locally with the `qa`
  profile below, or dispatch the existing workflow from this branch with the
  `preview` profile — same internal-APK shape and API env, and the QA app
  identity comes from `app.json` on this branch either way. Dispatch still
  requires the `EXPO_TOKEN` repository secret.
- `__tests__/app-config.spec.ts` identity/profile assertions updated for the
  QA package and `qa` profile so the config gate stays meaningful here.

Build (from `apps/mobile`, after Expo login):

```bash
pnpm build:qa
# equivalent: pnpm dlx eas-cli build --profile qa --platform android
```
