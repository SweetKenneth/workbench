# Moving Lovable Cloud apps into Supabase projects you own

Each imported project has a Database panel (Project > Database on the phone, the Database tab on a desktop). It never changes the Lovable Cloud backend. It copies what the app has into a new Supabase project you control, one approved step at a time.

There are two ways in. **FAILSAFE capture** takes everything. **Lovable's own export** takes the database only. Both end in the same restore.

## FAILSAFE kit: a backup system inside the app

For an app you want backed up from its own admin page, or one that cannot be reached any other way. Install it by pasting two messages into Lovable (Database → FAILSAFE kit → Copy part 1 and part 2; or `failsafe-kit/INSTALL-*.md`). The app gets /admin/failsafe:

1. Type a passphrase (it locks the secrets and Vault in the backup) and press **Make backup**. The page drives the backup function slice by slice: schema snapshot, every table (logins included), storage inventory, encrypted secrets.
2. **Copy Workbench link** (7 days) and paste it into Workbench → Database → **Download link**, or **Download zip** and upload it.
3. In Workbench: **Restore into target**, then **Use for storage and secrets** with the passphrase, then Copy storage and Copy secrets in the FAILSAFE section.

Details: `failsafe-kit/README.md`.

## FAILSAFE capture: everything, for any app

What it takes, from inside the app:

| | How |
| --- | --- |
| Database, complete and live | The app hands over its database address (sealed); this server makes a full `pg_dump` itself. No 5 GB cap, no once-a-day limit. Becomes a normal backup in the panel. |
| Logins | Users, identities, MFA factors and passkeys (Face ID), with password hashes, from that dump. |
| Storage | Every bucket with its settings, every file. Downloaded through short-lived links, kept as a backup copy on this server, uploaded to the new project. |
| Secrets | Every secret the app's functions see, values sealed in transit and stored encrypted here. Supabase's own (`SUPABASE_*`) are left out; Lovable-only ones (`LOVABLE_*`) are flagged. |
| Vault | Read unlocked from the live database (a Vault entry cannot be decrypted in another project), then recreated. |
| API map | `failsafe/` in the repository: how to call every table, view, database function, edge function and bucket, which secrets each function reads, `schema.sql`, `openapi.json`, and `MIGRATION.md` with what is left to do by hand. Secret values never appear there. |

Steps (Database panel → FAILSAFE):

1. **Start FAILSAFE** and paste the instruction into the app's chat in Lovable. It adds a temporary edge function, `failsafe-capture`, that only reads. Every answer is encrypted for this Workbench (RSA-OAEP-256 wrapping AES-256-GCM); it only answers to a one-time password it holds as a SHA-256, and stops answering after 48 hours.
2. **Read everything** once Lovable says the function is deployed.
3. Save the **target** (new project URL, service role key, database connection string) and a **Supabase access token** (supabase.com/dashboard/account/tokens).
4. **Restore into target**, **Copy storage** (then **Verify**), **Copy secrets**, **Deploy edge functions**. Each asks for its own typed approval.
5. When the app works on the new project: **Copy removal instruction** into Lovable, then **End capture** (forgets the captured keys, database address and secret values; the storage backup stays).

## What you need per app

- A new Supabase project you own (supabase.com). Note its URL (`https://<ref>.supabase.co`), its **service role key** (Project Settings > API) and its **database connection string** (Project Settings > Database, the direct connection, with the password).
- One of the two backups below.
- PostgreSQL client tools 15 or newer on the dev machine (`psql`, `pg_restore`).

## Path A: Lovable's own database export (recommended for Lovable Cloud)

Lovable Cloud does not hand out the service role key, so tools that read the database from outside cannot copy it. Lovable's built-in export can: In the Lovable project, More > Database > Manage > Settings > Export data. Lovable emails you when it is ready. Download it before you remove Cloud from a project, because removing the database deletes the export too.

The export is a `pg_dump` file. In the Database panel:

1. Save the target (URL, service role key, connection string).
2. Bring the export in, either way:
   - **Download to server (best for big files):** copy the export's download link from Lovable (Cloud → Storage, the `database_export_…` bucket) and paste it into **Download link**. The server fetches it straight from storage, so a multi-GB file never passes through your phone. Only `https://` links to public hosts are fetched; links to private, tailnet or loopback addresses are refused, including after redirects. Signed links expire, so paste a fresh one if you get an "expired" message.
   - **Upload a file instead:** for a file already on the device.

   Either way the file is hashed as it streams to disk, refused if the transfer ends early, and refused before it starts if the disk would drop under 2 GB free. Limit: 20 GB per file (`WORKBENCH_MAX_UPLOAD_MB`). The panel then reads it with `pg_restore --list` and shows the tables per schema and whether auth users are included.
3. **Restore into target**, and type the phrase it shows. See "The restore" below.

## The restore (both ways in)

Built to work for any app, not one in particular:

1. App schemas are created and the extensions the app used are switched on first, in the same schema they had (memory apps often keep `vector` in `public`; moving it would break every embedding column).
2. **Logins**: users, identities, MFA factors and passkey tables. Auth versions differ between projects, so rows go through a staging table and in by column name; required columns a newer version added are filled from the row (for example `identities.provider_id`). Sessions are not carried over: people sign in once more. Rows already there are skipped, so this step can be run again.
3. **App data**: every schema the app created (`public` and any others, such as `brain` or `memory`): tables, rows, functions, views, policies, triggers, sequences. Grants follow in their own step when every role they name exists.
4. **App pieces inside Supabase's schemas**: triggers on auth tables (the sign-up trigger that creates profiles), storage policies and triggers, realtime publication membership, and bucket records if the new project has none.
5. **Scheduled jobs** (pg_cron), separately, so a version difference cannot undo the rest; pg_cron must be on in the new project.
6. **Vault**, from the unlocked copy FAILSAFE took.
7. **Row counts**: every table counted while streaming, then again in the new project.

Everything streams through one rewrite: the old project's address (`<old ref>.supabase.co`) and keys become the new project's, so scheduled jobs, webhooks, Vault entries, database functions and stored file links point at the new project. Old keys come from the capture, or from the repository when there was no capture; new keys from the Management API when an access token is saved.

Each step is one transaction that rolls back on the first error. Restore into an empty project: if the app's tables already exist, step 3 refuses and nothing changes.

## Path B: a FAILSAFE v1 recovery set

For apps that carry FAILSAFE (as SHPBL does), a sealed recovery set (`.zip` with `MANIFEST.json`, one JSON file per table, and `restore.mjs`) works too:

1. Save the target.
2. Upload the zip. Every file is checked against its SHA-256 in MANIFEST.json; one altered byte and the restore is refused.
3. **Apply migrations**: runs the repository's `supabase/migrations` in filename order, in one transaction, so the schema exists.
4. **Restore rows**: runs FAILSAFE's own `restore.mjs`, a dry run first, then the real one. It checks the files again and retries tables whose foreign keys need another table first.
5. **Verify counts**: compares row counts on the target with the manifest.

FAILSAFE v1 carries public-table rows only. Its own README says so: no auth users or passwords, no storage file bytes. A download-plan zip (large backups) must be fetched with its `fetch-all` script first, then zipped and uploaded.

## After the data is in

- Without FAILSAFE capture: storage files, secrets and edge functions are not in Lovable's export. Use FAILSAFE capture for them.
- Settings that live outside the database, by hand in the new project: Authentication → URL Configuration (site and redirect URLs), Sign In / Providers (your own Google or Apple client; Lovable-managed Google sign-in does not move), Emails (templates, SMTP). `failsafe/MIGRATION.md` lists them per app.
- Functions that call Lovable's AI gateway (`LOVABLE_API_KEY`) need your own provider key.
- Point the app's code at the new project: Database → **Use your own Supabase in the code**. Paste the project's address and publishable key and type the phrase. `.env`, `supabase/config.toml`, the Supabase client and any file with the old address or key written into it (stored image links, for example) change in one commit you can undo from History; the preview uses the new project straight away, and Send puts it on GitHub. Secret keys are refused. On a repository shared with Lovable it asks for the stronger phrase `disconnect lovable backend`, because Lovable's build would stop using Lovable's backend; to keep Lovable working, use **Copy and continue** first and switch the copy.
- If you keep using Lovable for that app, connect the new Supabase project to it in Lovable.

## Why the npm package is not used

`@cmpsbl/failsafe` 5.1.0 on npm cannot move data: `createBackup()` returns counts and checksums but not the rows, and `migrate()` passes an empty `backupData` to `restore()`, which then stops at its first step. The FAILSAFE inside shpbl-master is the working one, and its recovery-set format is what this panel reads.
