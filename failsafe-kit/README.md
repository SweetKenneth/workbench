# FAILSAFE kit (v2)

A complete backup system you install inside a Lovable Cloud app. It adds:

- `supabase/functions/failsafe/index.ts`: the backup function. Admin-only (the `FAILSAFE_ADMIN_EMAILS` secret). It reads the app and writes only its own private bucket, `failsafe-backups`.
- `src/components/failsafe/FailsafePanel.tsx` and `failsafeRunner.ts`: the admin page (`/admin/failsafe`).

A backup holds:
- every table in every app schema, plus logins (users, identities, MFA factors, passkeys) with password hashes, as COPY slices with SHA-256 each;
- the schema: types, sequences, tables, functions, views, keys, indexes, triggers (including the sign-up trigger on auth.users), row level security and policies (storage policies too), realtime, grants;
- scheduled jobs;
- every storage file (listed in the manifest, fetched when you take the backup out);
- the app's secrets and Vault entries, encrypted with a passphrase you type (PBKDF2-SHA256, AES-256-GCM). Without a passphrase, secrets are left out.

The function works in small steps (edge functions get 2 s of CPU per call), driven by the admin page.

## Install

Paste `INSTALL-1-function.md`, then `INSTALL-2-admin-page.md`, into the app's chat in Lovable (or use the copy buttons in Workbench → Database → FAILSAFE kit). Lovable asks for the `FAILSAFE_ADMIN_EMAILS` value: your email.

## Use

In the app, open /admin/failsafe, type a passphrase, press **Make backup**. Then:
- **Copy Workbench link**: a 7-day link. In Workbench → Database, paste it into **Download link**. The server downloads every part and file and verifies them.
- **Download zip**: the whole backup as one zip on your device (up to about 1.5 GB).

In Workbench: **Restore into target** (schema, logins, rows, triggers, policies, realtime, jobs, Vault; old addresses and keys re-pointed), then **Use for storage and secrets** with the passphrase, then the copy steps in the FAILSAFE section.

Rebuild the install messages after changing the kit: `node failsafe-kit/build-prompts.mjs`.

Caveat: slices are taken one after another, not in one snapshot. Make the backup while the app is quiet.
