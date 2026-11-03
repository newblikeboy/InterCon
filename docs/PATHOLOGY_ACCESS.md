# Pathology software access

Implemented locally on 3 November 2026 for Pathlogy Native 3.15.0. Deploy InterCon before installing the new desktop build. No new server, database service or environment secret is required. Production has not been changed by this work.

## Administrator workflow

Sign in at `/admin/login`, open **Pathology**, then **Create user**. Supply a unique User ID, name/laboratory, password, session duration in minutes and an audit reason. Every account has the **administrator role inside the desktop software**. These accounts do not grant access to the InterCon admin/customer portals and are separate from WhatsApp workspace API keys.

User IDs are case-insensitive, 3–64 characters, starting with a letter/number and containing letters, numbers, `.`, `_`, `@` or `-`. Passwords need at least eight characters, letters and numbers, with a maximum of 72 UTF-8 bytes. Only bcrypt hashes are saved. Durations are whole minutes from 1 to 525600 (365 days). Each successful login receives the configured duration; this is a session limit, not a one-time lifetime allowance for an account. A new login starts another session while the account remains active.

**Edit / reset password** changes the name, duration, status or password. Leave the password blank to retain it. **Sign out** revokes all existing tokens for that account. Every edit also revokes existing tokens on the next online check; the new duration starts at the next login. All changes require a reason and commit atomically with an entry in **Activity & audit**. There is no account deletion or password-reveal endpoint.

An offline desktop cannot receive a later admin revocation or shorter duration. It continues only until its original expiry. When online, Pathlogy checks for revocation every 60 seconds; checks never refresh expiry.

## Desktop behavior

Production Pathlogy shows User ID and Password and signs in through `https://intercon.in`. Old local accounts are retained as historical data but cannot authenticate in remote mode. No first-use local account creation remains in production login, and the Users & roles menu is absent. All remotely authenticated accounts use the Admin role. No credentials are created automatically on the server.

The token stays in memory. App restart always requires another online login. The desktop can work offline until the original deadline. A Windows uptime clock, which includes sleep, and elapsed UTC time enforce the deadline conservatively. Moving the wall clock backwards cannot increase the remaining duration. Request transit time is deducted from the local lease.

At expiry, database access and keyboard/mouse/menu input are blocked, workspace windows are hidden and Login is shown. Unsaved entries remain in memory behind the lock. A fresh successful online login restores them. Cancelling Login offers an explicit exit confirmation before discarding unsaved entries. Saved patient records remain in the existing SQLite database. Manual sign-out retains the existing unsaved-work checks. Logout/normal close attempts online token revocation for up to two seconds and clears the memory token even if offline. Server logout revokes all tokens for that account; offline sign-out cannot notify other devices.

Older desktop binaries and deliberate modifications to a locally owned executable are outside this application access control. Distribute the new build to computers that must use timed access.

## Desktop API

These endpoints use the existing host, HTTPS and `Cache-Control: no-store`. No WhatsApp API key or browser Origin header is needed for native requests. Login has per-IP and per-account failed-attempt limits. Browser-origin policy remains enforced.

`POST /api/v1/pathology/login`

```json
{ "userId": "lab.demo", "password": "EXAMPLE_PASSWORD_ONLY" }
```

Success returns:

```json
{
  "success": true,
  "token": "SIGNED_TOKEN",
  "tokenType": "Bearer",
  "issuedAt": "2026-11-03T12:00:00.000Z",
  "expiresAt": "2026-11-03T12:15:00.000Z",
  "expiresInSeconds": 900,
  "user": { "userId": "lab.demo", "name": "Example lab", "role": "admin" },
  "offlinePolicy": "logout-at-expiry"
}
```

Invalid, missing, unknown and disabled credentials return the same 401 message. Clients must never store a password, log a token or extend expiry after successful API requests.

`GET /api/v1/pathology/session` with `Authorization: Bearer TOKEN` returns the user ID/name/admin role, original `expiresAt` and `remainingSeconds`. Expired, tampered, disabled and revoked sessions return 401. No refresh endpoint exists.

`POST /api/v1/pathology/logout` with the same header revokes all tokens for that account and returns `{ "success": true }`. Local logout must clear its token even when offline.

Tokens use HS256, issuer `intercon-api`, audience `intercon-pathology`, a dedicated key derived from the existing JWT secret, fixed `iat`/`exp`, `sub`, `role=admin`, `sv` and `jti`. Portal and pathology tokens cannot be substituted for each other. Never distribute the signing secret to desktop clients. The native client trusts the authenticated HTTPS login response and enforces its lifetime in memory.

## Admin API

All routes require the existing authenticated, verified platform administrator and trusted-origin protection for mutations:

- `GET /api/admin/pathology/users?q=lab&status=active&limit=50&after=OBJECT_ID`: bounded cursor pagination, `users` and `nextCursor`.
- `POST /api/admin/pathology/users`: `{ userId, name, password, durationMinutes, status?, reason }` → 201.
- `PATCH /api/admin/pathology/users/:id`: any of `{ name, password, durationMinutes, status, revokeSessions: true }`, plus mandatory `reason`. User ID is immutable.

Public projections and audit records never include password hashes, tokens or credentials.

## Deployment and checks

1. Deploy the updated InterCon code to its existing host, preserving production `.env`. Use the existing MongoDB replica-set/transaction configuration already required by admin actions.
2. Run `npm run db:indexes` or allow the startup index check to create the unique `PathologyUser.userId` index. No existing data is rewritten. Restart the API normally.
3. Create pathology users in the platform admin portal before distributing the desktop update.
4. Install Pathlogy Native 3.15.0. Existing clinical records, branding and WhatsApp settings stay in place. Login requires the deployed routes; an older server will deny startup access.
5. Verify with a synthetic account and one-minute duration: online login, disconnect internet, expiry/Login lock, reconnect and reauthenticate. Also verify normal sign-out and admin disable/revoke while online.

Local checks: `npm run check`, `npm test`, `npm run check:pathology`; in Pathlogy, `scripts/build.ps1 -Configuration Release` and `Pathlogy.Checks.exe --software-access artifacts/software-access-checks`. Automated API/native HTTP tests use synthetic/mocked data and no production credentials or services.

Local results: 147-file JavaScript syntax check, all 180 backend tests, 40 existing browser checks and the pathology browser suite passed. The final stricter Admin claim check also passed the nine focused pathology tests. Native Release built with zero warnings/errors; 45 software-access checks, 447 data/PDF checks and 59 menu/window checks passed. The new Login and InterCon desktop/mobile screens were visually inspected. Version 3.15.0 installer/portable archives were created; their manifest hashes, all 87 archived files and equality with the final tested Release executable were verified. Real production login and physical sleep/resume remain rollout checks.
