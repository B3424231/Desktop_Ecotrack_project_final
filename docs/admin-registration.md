# Public administrator registration

The current onboarding flow requires email verification. See the [capstone account and audit rollout](capstone-account-rollout.md) for function deployment, templates, and staging checks.

<strong>Register as an Administrator</strong> accepts a username, an email address, a
password and confirmation, and a workspace choice. Enter a new workspace name
or use an invitation code issued for the registration email. A campus administrator
can create an invitation under <strong>Profile → Existing campus</strong>. Codes
expire after 48 hours and are single-use.

The renderer validates the form and invokes the existing `auth-register-admin`
IPC channel. Electron retains its trusted local-page check and calls
`provision-admin` using a publishable key. Browser fixtures can call the same
function directly. No approval credentials or sign-in session are needed.

The hosted function source is in
`supabase/functions/provision-admin/index.ts` and `handler.mjs`. Deploy both files
to the configured Supabase project with JWT verification disabled, as on the
previous deployment. The hosted environment supplies `SUPABASE_URL` and
`SUPABASE_SERVICE_ROLE_KEY`; never put the service credential in renderer code.

Apply `20261204000300_administrator_workspaces.sql` from the Android repository's
Supabase migrations before deploying this function and distributing the Windows
build. The migration verifies that the dedicated database role has no existing
campus data or privileged RPC access. New workspaces use that role. Joining
the existing campus requires its invitation and confirmed email.

The function validates the profile, checks the service-only
`ecotrack_auth_attempt` counter, reserves workspace membership, then creates the
Supabase Auth user. The Auth transaction validates the role and consumes the
invitation when it links the reserved profile. Existing campus accounts and staff
continue to use the current campus workflows. Independent workspaces currently
support account verification, sign-in and administrator invitations. Location,
staff, equipment, telemetry, maintenance and scheduling are pending workspace
support.

Limits are 10 attempts per 15-minute counter window for the forwarded IP address
and normalized email address. Counter keys are hashes in a separate namespace
from sign-in attempts. A denied or unavailable counter stops registration before
any new account is created. IP-based limiting depends on the hosting gateway's
forwarded headers; email limits and database uniqueness also apply.

New administrators are created unconfirmed. Supabase sends a registration code,
and successful verification enables ordinary email/password sign-in. The isolated
verification session is revoked after use. Registration preserves the current
desktop session. A definite Auth rejection
removes only the just-created, still-unlinked profile. An uncertain transport
result retains potentially committed data and asks the user to check/sign in
before retrying.

Focused checks use synthetic fixtures and do not create real accounts:

```powershell
node --test scripts/test_admin_registration.js scripts/test_public_admin_handler.js scripts/test_account_workspace.js
node scripts/test_admin_registration_browser.js
node scripts/verify_current_ui_assets.js
npm test
```

Run `npm run test:database` in the Android repository to test the shared
migration, invitation rules and campus permissions with a disposable database.

Browser output can be redirected with `ECOTRACK_ADMIN_TEST_OUTPUT`. Set
`ECOTRACK_PLAYWRIGHT` and `ECOTRACK_CHROME` if those tools are not installed in the
project. Restart the desktop application after changing the Electron registration
handler so the main process loads the updated helper.
