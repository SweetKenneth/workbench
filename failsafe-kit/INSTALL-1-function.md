Install FAILSAFE, part 1 of 2: the backup function.

Create this Supabase edge function exactly as written. Do not change, shorten or reformat the code. Keep the default sign-in check for it (verify_jwt stays on; do not add it to config.toml with verify_jwt = false).

Then add a secret named FAILSAFE_ADMIN_EMAILS and ask me for its value (my email address; several can be separated by commas). Only those signed-in users can make or download backups.

Deploy the function. Do not change anything else in the project.

`supabase/functions/failsafe/index.ts`

```ts
// FAILSAFE v2 (backup kit). Install as the Supabase edge function "failsafe".
//
// Makes a complete backup of this app's backend from inside the app, in small steps the admin page
// drives (edge functions get 2 s of CPU and 150-400 s per call, so nothing is done in one go):
//   start      plan the backup, write the schema (schema-pre.sql, schema-post.sql, cron.sql) and the
//              encrypted secrets file, list every table slice to export
//   slice      export one slice of one table (COPY text, gzip) into the backup folder
//   storage    list one page of a storage bucket (the admin page walks the folders)
//   finish     write MANIFEST.json (what is in the backup, with row counts and SHA-256 per part)
//   link       a 7-day import link for Workbench: every part and every storage file, signed
//   download   short-lived links for the admin page's "Download zip"
//   list, delete
// Backups live in the private bucket "failsafe-backups". Only signed-in users whose email is in the
// FAILSAFE_ADMIN_EMAILS secret can call it. It only reads the app; it writes only its backup folder.
import postgres from "npm:postgres@3.4.5";

const BUCKET = "failsafe-backups";
const SLICE_BYTES = 16 * 1024 * 1024;
const MANAGED = new Set(["auth", "storage", "realtime", "_realtime", "extensions", "graphql", "graphql_public", "pgbouncer",
  "pgsodium", "pgsodium_masks", "vault", "supabase_functions", "supabase_migrations", "net", "cron", "_analytics",
  "information_schema", "pgmq", "pgmq_public", "topology", "tiger", "tiger_data", "pgtle", "pg_catalog", "failsafe"]);
const AUTH_TABLE = (name: string) => ["users", "identities", "mfa_factors"].includes(name) || /webauthn|passkey/i.test(name);
const SKIP_SECRET = (name: string) => ["SUPABASE_", "SB_", "DENO_"].some((p) => name.startsWith(p))
  || ["PATH", "HOME", "HOSTNAME", "PWD", "LANG", "TZ", "TERM", "SHLVL", "_", "USER", "LC_ALL", "NO_COLOR", "FAILSAFE_ADMIN_EMAILS"].includes(name)
  || /^(HTTPS?|NO|ALL)_PROXY$/i.test(name);

const env = (name: string) => Deno.env.get(name) ?? "";
const SUPABASE_URL = env("SUPABASE_URL");
const SERVICE_KEY = env("SUPABASE_SERVICE_ROLE_KEY") || env("SUPABASE_SECRET_KEY");
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });
const qi = (name: string) => `"${name.replace(/"/g, '""')}"`;
const ql = (value: string) => `'${value.replace(/'/g, "''")}'`;
const enc = new TextEncoder();

let sqlClient: ReturnType<typeof postgres> | null = null;
const db = () => (sqlClient ??= postgres(env("SUPABASE_DB_URL"), { prepare: false, max: 1, idle_timeout: 5, connect_timeout: 15 }));

async function storageFetch(path: string, init: RequestInit = {}) {
  const res = await fetch(`${SUPABASE_URL}/storage/v1${path}`, { ...init, headers: { Authorization: `Bearer ${SERVICE_KEY}`, apikey: SERVICE_KEY, ...(init.headers ?? {}) } });
  if (!res.ok) throw new Error(`storage ${path.split("/").slice(0, 3).join("/")} answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res;
}
const storageJson = async (path: string, body?: unknown) => (await storageFetch(path, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
const put = (path: string, data: Uint8Array | string, type: string) =>
  storageFetch(`/object/${BUCKET}/${path}`, { method: "POST", headers: { "Content-Type": type, "x-upsert": "true" }, body: typeof data === "string" ? enc.encode(data) : data });
const getText = async (path: string) => (await storageFetch(`/object/${BUCKET}/${path}`)).text();
const hex = (buf: ArrayBuffer) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
const b64 = (bytes: Uint8Array) => { let s = ""; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s); };

async function ensureBucket() {
  const res = await fetch(`${SUPABASE_URL}/storage/v1/bucket`, {
    method: "POST", headers: { Authorization: `Bearer ${SERVICE_KEY}`, apikey: SERVICE_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ id: BUCKET, name: BUCKET, public: false }),
  });
  if (!res.ok) { const text = await res.text(); if (!/exist|Duplicate|409/i.test(text) && res.status !== 409) throw new Error(`could not create the backup bucket: ${text.slice(0, 200)}`); }
}

async function requireAdmin(req: Request) {
  const allowed = env("FAILSAFE_ADMIN_EMAILS").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!allowed.length) throw Object.assign(new Error("Add the secret FAILSAFE_ADMIN_EMAILS (your email) to use FAILSAFE."), { status: 403 });
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { Authorization: `Bearer ${token}`, apikey: env("SUPABASE_ANON_KEY") || SERVICE_KEY } });
  const user = res.ok ? await res.json() : null;
  if (!user?.email || !allowed.includes(String(user.email).toLowerCase())) throw Object.assign(new Error("Only FAILSAFE admins can do this."), { status: 403 });
  return String(user.email);
}

async function seal(value: unknown, passphrase: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const base = await crypto.subtle.importKey("raw", enc.encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations: 310000, hash: "SHA-256" }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(JSON.stringify(value))));
  return { v: 1, kdf: "PBKDF2-SHA256", iterations: 310000, salt: b64(salt), iv: b64(iv), data: b64(data) };
}

/* ------------------------------------------------------------------ schema snapshot */

// deno-lint-ignore no-explicit-any
async function snapshot(sql: any, schemas: string[]) {
  const pre: string[] = ["-- FAILSAFE schema snapshot, part 1 of 2 (before the data)", "SET check_function_bodies = false;", "SET client_min_messages = warning;"];
  const post: string[] = ["-- FAILSAFE schema snapshot, part 2 of 2 (after the data)"];
  const notes: string[] = [];
  for (const s of schemas) pre.push(`CREATE SCHEMA IF NOT EXISTS ${qi(s)};`);
  for (const e of await sql`select e.extname, n.nspname from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname <> 'plpgsql' order by 1`)
    pre.push(`CREATE EXTENSION IF NOT EXISTS ${qi(e.extname)} WITH SCHEMA ${qi(e.nspname)};`);
  const notExt = (col: string) => `not exists (select 1 from pg_depend d where d.objid = ${col} and d.deptype = 'e')`;
  for (const t of await sql.unsafe(`select n.nspname, t.typname, array_agg(e.enumlabel::text order by e.enumsortorder) labels from pg_type t
      join pg_namespace n on n.oid = t.typnamespace join pg_enum e on e.enumtypid = t.oid where n.nspname = any($1) and ${notExt("t.oid")} group by 1, 2 order by min(t.oid)`, [schemas]))
    pre.push(`CREATE TYPE ${qi(t.nspname)}.${qi(t.typname)} AS ENUM (${t.labels.map(ql).join(", ")});`);
  for (const t of await sql.unsafe(`select n.nspname, t.typname, string_agg(format('%I %s', a.attname, format_type(a.atttypid, a.atttypmod)), ', ' order by a.attnum) cols
      from pg_type t join pg_namespace n on n.oid = t.typnamespace join pg_class c on c.oid = t.typrelid join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
      where t.typtype = 'c' and c.relkind = 'c' and n.nspname = any($1) and ${notExt("t.oid")} group by 1, 2, t.oid order by t.oid`, [schemas]))
    pre.push(`CREATE TYPE ${qi(t.nspname)}.${qi(t.typname)} AS (${t.cols});`);
  for (const t of await sql.unsafe(`select n.nspname, t.typname, format_type(t.typbasetype, t.typtypmod) base, t.typnotnull, t.typdefault,
      (select string_agg(pg_get_constraintdef(c.oid), ' ') from pg_constraint c where c.contypid = t.oid) checks
      from pg_type t join pg_namespace n on n.oid = t.typnamespace where t.typtype = 'd' and n.nspname = any($1) and ${notExt("t.oid")} order by t.oid`, [schemas]))
    pre.push(`CREATE DOMAIN ${qi(t.nspname)}.${qi(t.typname)} AS ${t.base}${t.typdefault ? ` DEFAULT ${t.typdefault}` : ""}${t.typnotnull ? " NOT NULL" : ""}${t.checks ? ` ${t.checks}` : ""};`);
  for (const q of await sql.unsafe(`select n.nspname, c.relname, format_type(s.seqtypid, null) typ, s.seqstart, s.seqincrement, s.seqmin, s.seqmax, s.seqcache, s.seqcycle
      from pg_sequence s join pg_class c on c.oid = s.seqrelid join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = any($1) and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype in ('i', 'e')) order by c.oid`, [schemas]))
    pre.push(`CREATE SEQUENCE IF NOT EXISTS ${qi(q.nspname)}.${qi(q.relname)} AS ${q.typ} INCREMENT ${q.seqincrement} MINVALUE ${q.seqmin} MAXVALUE ${q.seqmax} START ${q.seqstart} CACHE ${q.seqcache}${q.seqcycle ? " CYCLE" : ""};`);
  // Functions go where their argument and return types exist: before tables (column defaults may call
  // them), after tables when they take or return a table's rows, after views when they use a view's.
  const usesRel = (kinds: string) => `exists (select 1 from pg_depend d join pg_type t on t.oid = d.refobjid join pg_class c on c.oid = t.typrelid
      where d.classid = 'pg_proc'::regclass and d.objid = p.oid and c.relkind in (${kinds}))`;
  const functions = await sql.unsafe(`select pg_get_functiondef(p.oid) def, ${usesRel("'r', 'p'")} uses_table, ${usesRel("'v', 'm'")} uses_view
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = any($1) and p.prokind in ('f', 'p') and ${notExt("p.oid")} order by p.oid`, [schemas]);
  for (const f of functions.filter((x: { uses_table: boolean; uses_view: boolean }) => !x.uses_table && !x.uses_view)) pre.push(`${String(f.def).trim()};`);

  const tables = await sql.unsafe(`select c.oid::int8 oid, n.nspname, c.relname, c.relkind, c.relrowsecurity, c.relforcerowsecurity, c.relispartition
      from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = any($1) and c.relkind in ('r', 'p') and ${notExt("c.oid")} order by c.oid`, [schemas]);
  const tableOids = tables.filter((t) => !t.relispartition && t.relkind === "r").map((t) => t.oid);
  for (const t of tables) if (t.relkind === "p" || t.relispartition) notes.push(`Partitioned table ${t.nspname}.${t.relname} is not included (not supported by this kit).`);
  const columns = await sql.unsafe(`select a.attrelid::int8 rel, a.attname, format_type(a.atttypid, a.atttypmod) typ, a.attnotnull, pg_get_expr(d.adbin, d.adrelid) def, a.attidentity, a.attgenerated
      from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
      where a.attrelid = any($1::oid[]) and a.attnum > 0 and not a.attisdropped order by a.attrelid, a.attnum`, [tableOids]);
  const constraints = await sql.unsafe(`select conrelid::int8 rel, conname, contype, pg_get_constraintdef(oid) def from pg_constraint
      where conrelid = any($1::oid[]) and contype in ('p', 'u', 'c', 'x', 'f') and coninhcount = 0 order by contype = 'f', oid`, [tableOids]);
  const out: { schema: string; table: string; oid: number; columns: string[] }[] = [];
  for (const t of tables.filter((x) => tableOids.includes(x.oid))) {
    const name = `${qi(t.nspname)}.${qi(t.relname)}`;
    const cols = columns.filter((c) => c.rel === t.oid);
    pre.push(`CREATE TABLE ${name} (\n  ${cols.map((c) => `${qi(c.attname)} ${c.typ}${c.attgenerated === "s" ? ` GENERATED ALWAYS AS (${c.def}) STORED` : c.def ? ` DEFAULT ${c.def}` : ""}${c.attidentity === "a" ? " GENERATED ALWAYS AS IDENTITY" : c.attidentity === "d" ? " GENERATED BY DEFAULT AS IDENTITY" : ""}${c.attnotnull ? " NOT NULL" : ""}`).join(",\n  ")}\n);`);
    for (const k of constraints.filter((c) => c.rel === t.oid)) (k.contype === "f" ? post : pre).push(`ALTER TABLE ONLY ${name} ADD CONSTRAINT ${qi(k.conname)} ${k.def};`);
    if (t.relrowsecurity) post.push(`ALTER TABLE ${name} ENABLE ROW LEVEL SECURITY;`);
    if (t.relforcerowsecurity) post.push(`ALTER TABLE ${name} FORCE ROW LEVEL SECURITY;`);
    out.push({ schema: t.nspname, table: t.relname, oid: Number(t.oid), columns: cols.filter((c) => c.attgenerated !== "s").map((c) => c.attname) });
  }
  for (const f of functions.filter((x: { uses_table: boolean; uses_view: boolean }) => x.uses_table && !x.uses_view)) pre.push(`${String(f.def).trim()};`);
  const views = await sql.unsafe(`select c.oid::int8 oid, n.nspname, c.relname, c.relkind, c.reloptions, pg_get_viewdef(c.oid) def from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = any($1) and c.relkind in ('v', 'm') and ${notExt("c.oid")} order by c.oid`, [schemas]);
  for (const v of views) {
    const body = String(v.def).trim().replace(/;$/, "");
    const options = v.reloptions?.length ? ` WITH (${v.reloptions.join(", ")})` : "";
    if (v.relkind === "v") pre.push(`CREATE VIEW ${qi(v.nspname)}.${qi(v.relname)}${options} AS ${body};`);
    else { pre.push(`CREATE MATERIALIZED VIEW ${qi(v.nspname)}.${qi(v.relname)}${options} AS ${body} WITH NO DATA;`); post.push(`REFRESH MATERIALIZED VIEW ${qi(v.nspname)}.${qi(v.relname)};`); }
  }
  for (const f of functions.filter((x: { uses_view: boolean }) => x.uses_view)) pre.push(`${String(f.def).trim()};`);
  const indexRels = [...tableOids, ...views.filter((v) => v.relkind === "m").map((v) => v.oid)];
  for (const i of await sql.unsafe(`select pg_get_indexdef(i.indexrelid) def from pg_index i where i.indrelid = any($1::oid[])
      and not exists (select 1 from pg_constraint k where k.conindid = i.indexrelid and k.contype in ('p', 'u', 'x')) order by i.indexrelid`, [indexRels]))
    post.push(`${i.def};`);
  for (const s of await sql.unsafe(`select schemaname, sequencename, last_value from pg_sequences where schemaname = any($1) and last_value is not null`, [schemas]))
    post.push(`SELECT pg_catalog.setval(${ql(`${qi(s.schemaname)}.${qi(s.sequencename)}`)}, ${s.last_value}, true);`);
  for (const q of await sql.unsafe(`select dn.nspname seqschema, dc.relname seq, n.nspname, c.relname, a.attname from pg_depend d
      join pg_class dc on dc.oid = d.objid and dc.relkind = 'S' join pg_namespace dn on dn.oid = dc.relnamespace
      join pg_class c on c.oid = d.refobjid join pg_namespace n on n.oid = c.relnamespace join pg_attribute a on a.attrelid = c.oid and a.attnum = d.refobjsubid
      where d.deptype = 'a' and dn.nspname = any($1)`, [schemas]))
    post.push(`ALTER SEQUENCE ${qi(q.seqschema)}.${qi(q.seq)} OWNED BY ${qi(q.nspname)}.${qi(q.relname)}.${qi(q.attname)};`);
  for (const t of await sql.unsafe(`select pg_get_triggerdef(t.oid) def from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
      join pg_proc p on p.oid = t.tgfoid join pg_namespace pn on pn.oid = p.pronamespace
      where not t.tgisinternal and (n.nspname = any($1) or (n.nspname in ('auth', 'storage') and pn.nspname = any($1))) order by t.oid`, [schemas]))
    post.push(`${t.def};`);
  for (const p of await sql.unsafe(`select schemaname, tablename, policyname, permissive, roles, cmd, qual, with_check from pg_policies
      where schemaname = any($1) or (schemaname = 'storage' and tablename in ('objects', 'buckets'))`, [schemas])) {
    const list = Array.isArray(p.roles) ? p.roles as string[] : String(p.roles).replace(/^\{|\}$/g, "").split(",").map((r) => r.replace(/^"|"$/g, ""));
    const roles = list.map((r) => (r === "public" ? "public" : qi(r))).join(", ");
    post.push(`CREATE POLICY ${qi(p.policyname)} ON ${qi(p.schemaname)}.${qi(p.tablename)} AS ${p.permissive} FOR ${p.cmd} TO ${roles}${p.qual ? ` USING (${p.qual})` : ""}${p.with_check ? ` WITH CHECK (${p.with_check})` : ""};`);
  }
  for (const r of await sql.unsafe(`select schemaname, tablename from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = any($1)`, [schemas]))
    post.push(`ALTER PUBLICATION supabase_realtime ADD TABLE ${qi(r.schemaname)}.${qi(r.tablename)};`);
  for (const s of schemas.filter((x) => x !== "public")) for (const role of ["anon", "authenticated", "service_role"]) {
    const [{ ok }] = await sql.unsafe(`select has_schema_privilege($1, $2, 'USAGE') ok`, [role, s]);
    if (ok) post.push(`GRANT USAGE ON SCHEMA ${qi(s)} TO ${role};`);
  }
  for (const g of await sql.unsafe(`select table_schema, table_name, grantee, string_agg(privilege_type, ', ') privs from information_schema.role_table_grants
      where table_schema = any($1) and grantee in ('anon', 'authenticated', 'service_role') group by 1, 2, 3`, [schemas]))
    post.push(`GRANT ${g.privs} ON ${qi(g.table_schema)}.${qi(g.table_name)} TO ${g.grantee};`);

  const cron: string[] = ["-- FAILSAFE scheduled jobs (needs pg_cron switched on)"];
  try {
    for (const j of await sql`select jobname, schedule, command from cron.job order by jobid`)
      cron.push(j.jobname ? `SELECT cron.schedule(${ql(j.jobname)}, ${ql(j.schedule)}, ${ql(j.command)});` : `SELECT cron.schedule(${ql(j.schedule)}, ${ql(j.command)});`);
  } catch { /* no pg_cron */ }
  return { pre: pre.join("\n\n") + "\n", post: post.join("\n\n") + "\n", cron: cron.join("\n") + "\n", tables: out, notes };
}

/* ------------------------------------------------------------------ operations */

async function start(body: Record<string, unknown>, admin: string) {
  await ensureBucket();
  const id = `fs-${new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "")}-${crypto.randomUUID().slice(0, 6)}`;
  const sql = db();
  // deno-lint-ignore no-explicit-any
  const plan = await sql.begin(async (tx: any) => {
    await tx.unsafe("set local search_path = ''");
    const [{ version }] = await tx`select current_setting('server_version') version`;
    const all = await tx`select nspname from pg_namespace where nspname !~ '^pg_' order by 1`;
    const schemas = all.map((r) => r.nspname as string).filter((s) => !MANAGED.has(s));
    const snap = await snapshot(tx, schemas);
    const authTables = (await tx`select c.oid::int8 oid, c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'auth' and c.relkind = 'r'`)
      .filter((t) => AUTH_TABLE(t.relname));
    const authCols = await tx.unsafe(`select attrelid::int8 rel, attname from pg_attribute where attrelid = any($1::oid[]) and attnum > 0 and not attisdropped and attgenerated = '' order by attrelid, attnum`, [authTables.map((t) => t.oid)]);
    const tables = [
      ...authTables.sort((a, b) => (a.relname === "users" ? -1 : b.relname === "users" ? 1 : a.relname === "identities" ? -1 : 1))
        .map((t) => ({ schema: "auth", table: t.relname as string, oid: Number(t.oid), columns: authCols.filter((c) => c.rel === t.oid).map((c) => c.attname as string) })),
      ...snap.tables,
    ];
    const sizes = await tx.unsafe(`select c.oid::int8 oid, pg_relation_size(c.oid) heap, pg_total_relation_size(c.oid) - pg_indexes_size(c.oid) total, current_setting('block_size')::int block
      from pg_class c where c.oid = any($1::oid[])`, [tables.map((t) => t.oid)]);
    const slices: { schema: string; table: string; from: number; to: number | null }[] = [];
    for (const t of tables) {
      const size = sizes.find((s) => Number(s.oid) === t.oid);
      const pages = size ? Math.ceil(Number(size.heap) / size.block) : 0;
      const perPage = pages ? Number(size!.total) / pages : 0;
      const step = perPage ? Math.max(1, Math.floor(SLICE_BYTES / perPage)) : pages + 1;
      for (let from = 0; from < pages; from += step) slices.push({ schema: t.schema, table: t.table, from, to: from + step < pages ? from + step : null });
      if (!pages) slices.push({ schema: t.schema, table: t.table, from: 0, to: null });
    }
    let vault: unknown[] = [];
    try { vault = await tx`select name, description, decrypted_secret as secret from vault.decrypted_secrets order by name`; } catch { /* no vault */ }
    return { version, schemas, snap, tables, slices, vault };
  });
  await put(`${id}/schema-pre.sql`, plan.snap.pre, "application/sql");
  await put(`${id}/schema-post.sql`, plan.snap.post, "application/sql");
  await put(`${id}/cron.sql`, plan.snap.cron, "application/sql");
  const secrets: Record<string, string> = {};
  for (const [name, value] of Object.entries(Deno.env.toObject())) if (!SKIP_SECRET(name)) secrets[name] = value;
  const passphrase = String(body.passphrase ?? "");
  if (passphrase.length >= 8) {
    await put(`${id}/secrets.enc.json`, JSON.stringify(await seal({ secrets, vault: plan.vault, platform: { url: SUPABASE_URL, anonKey: env("SUPABASE_ANON_KEY") || null, serviceKey: SERVICE_KEY || null } }, passphrase)), "application/json");
  }
  const meta = { id, createdAt: new Date().toISOString(), createdBy: admin, postgres: plan.version, schemas: plan.schemas, tables: plan.tables.map(({ oid: _o, ...t }) => t), slices: plan.slices,
    secretNames: Object.keys(secrets).sort(), vaultNames: (plan.vault as { name: string }[]).map((v) => v.name), secretsIncluded: passphrase.length >= 8, notes: plan.snap.notes };
  await put(`${id}/plan.json`, JSON.stringify(meta), "application/json");
  const buckets = (await storageJson("/bucket")).filter((b: { id: string }) => b.id !== BUCKET);
  return { ...meta, buckets };
}

async function slice(body: Record<string, unknown>) {
  const id = String(body.id ?? "");
  const index = Number(body.index);
  const plan = JSON.parse(await getText(`${id}/plan.json`));
  const s = plan.slices[index];
  if (!s) throw new Error("no such slice");
  const t = plan.tables.find((x: { schema: string; table: string }) => x.schema === s.schema && x.table === s.table);
  const range = `ctid >= '(${s.from},0)'::tid${s.to === null ? "" : ` and ctid < '(${s.to},0)'::tid`}`;
  const query = `copy (select ${t.columns.map(qi).join(", ")} from ${qi(s.schema)}.${qi(s.table)} where ${range}) to stdout`;
  const stream = await db().unsafe(query).readable();
  let rows = 0;
  const gzip = new CompressionStream("gzip");
  const writer = gzip.writable.getWriter();
  const collected = (async () => { const chunks: Uint8Array[] = []; for await (const c of gzip.readable) chunks.push(c); return chunks; })();
  for await (const chunk of stream) {
    const bytes = chunk instanceof Uint8Array ? chunk : enc.encode(String(chunk));
    for (let i = 0; i < bytes.length; i++) if (bytes[i] === 10) rows++;
    await writer.write(bytes);
  }
  await writer.close();
  const chunks = await collected;
  const data = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const c of chunks) { data.set(c, offset); offset += c.length; }
  const path = `${id}/data/${s.schema}.${s.table}.${String(index).padStart(5, "0")}.copy.gz`;
  await put(path, data, "application/gzip");
  return { index, schema: s.schema, table: s.table, path, rows, bytes: data.length, sha256: hex(await crypto.subtle.digest("SHA-256", data)) };
}

async function finish(body: Record<string, unknown>) {
  const id = String(body.id ?? "");
  const plan = JSON.parse(await getText(`${id}/plan.json`));
  const parts = (body.parts as { index: number; path: string; rows: number; bytes: number; sha256: string }[]) ?? [];
  if (parts.length !== plan.slices.length) throw new Error(`expected ${plan.slices.length} parts, got ${parts.length}`);
  const files = ["schema-pre.sql", "schema-post.sql", "cron.sql", ...(plan.secretsIncluded ? ["secrets.enc.json"] : [])];
  const manifest = {
    kind: "shpbl.failsafe.backup", version: 2, id, createdAt: plan.createdAt, finishedAt: new Date().toISOString(), createdBy: plan.createdBy,
    source: { url: SUPABASE_URL, ref: new URL(SUPABASE_URL).hostname.split(".")[0], postgres: plan.postgres },
    schemas: plan.schemas, notes: plan.notes, files, secretNames: plan.secretNames, vaultNames: plan.vaultNames, secretsIncluded: plan.secretsIncluded,
    tables: plan.tables.map((t: { schema: string; table: string; columns: string[] }) => {
      const mine = parts.filter((p) => plan.slices[p.index].schema === t.schema && plan.slices[p.index].table === t.table).sort((a, b) => a.index - b.index);
      return { ...t, rows: mine.reduce((n, p) => n + p.rows, 0), parts: mine.map(({ path, rows, bytes, sha256 }) => ({ path: path.slice(id.length + 1), rows, bytes, sha256 })) };
    }),
    storage: { buckets: body.buckets ?? [], objects: body.objects ?? [] },
  };
  await put(`${id}/MANIFEST.json`, JSON.stringify(manifest, null, 1), "application/json");
  return { id, tables: manifest.tables.length, rows: manifest.tables.reduce((n: number, t: { rows: number }) => n + t.rows, 0) };
}

async function signAll(bucket: string, paths: string[], expiresIn: number) {
  const out = new Map<string, string>();
  for (let i = 0; i < paths.length; i += 500) {
    const signed = await storageJson(`/object/sign/${encodeURIComponent(bucket)}`, { expiresIn, paths: paths.slice(i, i + 500) });
    for (const s of signed) if (s.signedURL) out.set(s.path, `${SUPABASE_URL}/storage/v1/${String(s.signedURL).replace(/^\//, "")}`);
  }
  return out;
}

async function links(id: string, expiresIn: number) {
  const manifest = JSON.parse(await getText(`${id}/MANIFEST.json`));
  const own = [`${id}/MANIFEST.json`, ...manifest.files.map((f: string) => `${id}/${f}`), ...manifest.tables.flatMap((t: { parts: { path: string }[] }) => t.parts.map((p) => `${id}/${p.path}`))];
  const ownLinks = await signAll(BUCKET, own, expiresIn);
  const files: Record<string, string> = {};
  for (const path of own) files[path.slice(id.length + 1)] = ownLinks.get(path)!;
  const storage: { bucket: string; path: string; url: string }[] = [];
  const byBucket = new Map<string, string[]>();
  for (const o of manifest.storage.objects as { bucket: string; path: string }[]) byBucket.set(o.bucket, [...(byBucket.get(o.bucket) ?? []), o.path]);
  for (const [bucket, paths] of byBucket) { const signed = await signAll(bucket, paths, expiresIn); for (const p of paths) if (signed.get(p)) storage.push({ bucket, path: p, url: signed.get(p)! }); }
  return { manifest, files, storage };
}

async function handle(op: string, body: Record<string, unknown>, admin: string) {
  if (op === "start") return start(body, admin);
  if (op === "slice") return slice(body);
  if (op === "storage") {
    const bucket = String(body.bucket ?? "");
    return { entries: await storageJson(`/object/list/${encodeURIComponent(bucket)}`, { prefix: String(body.prefix ?? ""), limit: 1000, offset: Number(body.offset ?? 0), sortBy: { column: "name", order: "asc" } }) };
  }
  if (op === "finish") return finish(body);
  if (op === "link") {
    const id = String(body.id ?? "");
    const all = await links(id, 7 * 24 * 3600);
    const name = `${id}/import-${crypto.randomUUID().slice(0, 8)}.json`;
    await put(name, JSON.stringify({ kind: "shpbl.failsafe.import", version: 2, id, expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(), ...all }), "application/json");
    return { url: (await signAll(BUCKET, [name], 7 * 24 * 3600)).get(name), expiresInDays: 7 };
  }
  if (op === "download") return links(String(body.id ?? ""), 3600);
  if (op === "list") {
    await ensureBucket();
    const entries = await storageJson(`/object/list/${BUCKET}`, { prefix: "", limit: 1000, offset: 0, sortBy: { column: "name", order: "desc" } });
    const out = [];
    for (const e of entries.filter((x: { id: string | null }) => x.id === null)) {
      try { const m = JSON.parse(await getText(`${e.name}/MANIFEST.json`)); out.push({ id: e.name, finishedAt: m.finishedAt, tables: m.tables.length, rows: m.tables.reduce((n: number, t: { rows: number }) => n + t.rows, 0), files: m.storage.objects.length, secrets: m.secretsIncluded }); }
      catch { out.push({ id: e.name, finishedAt: null }); }
    }
    return { backups: out };
  }
  if (op === "delete") {
    const id = String(body.id ?? "");
    if (!/^fs-[\w-]+$/.test(id)) throw new Error("bad backup id");
    const walk = async (prefix: string): Promise<string[]> => {
      const entries = await storageJson(`/object/list/${BUCKET}`, { prefix, limit: 1000, offset: 0 });
      const out: string[] = [];
      for (const e of entries) out.push(...(e.id === null ? await walk(`${prefix}${e.name}/`) : [`${prefix}${e.name}`]));
      return out;
    };
    const paths = await walk(`${id}/`);
    for (let i = 0; i < paths.length; i += 500) await storageFetch(`/object/${BUCKET}`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prefixes: paths.slice(i, i + 500) }) });
    return { deleted: paths.length };
  }
  throw new Error("unknown operation");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const admin = await requireAdmin(req);
    const body = await req.json().catch(() => ({}));
    return reply(await handle(String(body.op ?? ""), body, admin));
  } catch (error) {
    const status = (error as { status?: number }).status ?? 500;
    return reply({ error: String((error as Error)?.message ?? error) }, status);
  }
});
```
