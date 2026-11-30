# Moving Lovable Cloud databases into Supabase projects you own

Each imported project has a Database panel (Project > Database on the phone, the Database tab on a desktop). It never touches the Lovable Cloud backend. It restores backups you downloaded into a new Supabase project you control, one approved step at a time.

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
3. **Restore into target**, and type the phrase it shows (it names the target project). Two passes, each in one transaction that rolls back on the first error:
   - auth users and identities, with their password hashes, so nobody has to reset a password;
   - the public schema: tables, rows, constraints, functions and row level security policies.

Big restores can run for hours; each pass may take up to 6 hours (`WORKBENCH_RESTORE_MAX_MINUTES`). Size the target first: Supabase's Free plan includes a 500 MB database and a small fixed disk, so a database of several GB needs a Pro project (disk grows automatically there).

Users go first because app tables such as `profiles` usually reference `auth.users`. Restore into an empty project: if tables already exist, the restore fails and changes nothing.

Tested here against PostgreSQL 16 with a Supabase-shaped database (auth users with bcrypt hashes, identities, profiles and notes with foreign keys, an RLS policy). Not yet tried with a real Lovable export file; if its auth tables have columns the new project lacks (different auth versions), the first pass rolls back and says which column.

## Path B: a FAILSAFE recovery set

For apps that carry FAILSAFE (as SHPBL does), a sealed recovery set (`.zip` with `MANIFEST.json`, one JSON file per table, and `restore.mjs`) works too:

1. Save the target.
2. Upload the zip. Every file is checked against its SHA-256 in MANIFEST.json; one altered byte and the restore is refused.
3. **Apply migrations**: runs the repository's `supabase/migrations` in filename order, in one transaction, so the schema exists.
4. **Restore rows**: runs FAILSAFE's own `restore.mjs`, a dry run first, then the real one. It checks the files again and retries tables whose foreign keys need another table first.
5. **Verify counts**: compares row counts on the target with the manifest.

FAILSAFE v1 carries public-table rows only. Its own README says so: no auth users or passwords, no storage file bytes. A download-plan zip (large backups) must be fetched with its `fetch-all` script first, then zipped and uploaded.

## After the data is in

- Storage bucket files: copy them separately (the database only holds their records).
- Edge functions and their secrets: deploy them to the new project yourself; agents cannot deploy.
- Point the app at the new project in Build mode on a working branch, for example: "Point the Supabase client at the new project using VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY from env." Then push, preview on Vercel, and merge when it works.
- If you keep using Lovable for that app, connect the new Supabase project to it in Lovable.

## Why the npm package is not used

`@cmpsbl/failsafe` 5.1.0 on npm cannot move data: `createBackup()` returns counts and checksums but not the rows, and `migrate()` passes an empty `backupData` to `restore()`, which then stops at its first step. The FAILSAFE inside shpbl-master is the working one, and its recovery-set format is what this panel reads.
