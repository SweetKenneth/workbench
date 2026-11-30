Install FAILSAFE, part 2 of 2: the admin page.

Create these two files exactly as written. Do not change, shorten or reformat the code.

Then add a page at /admin/failsafe that renders the default export of src/components/failsafe/FailsafePanel.tsx. If the app already has an admin area, put the page there with the same protection and add "FAILSAFE" to the admin navigation; otherwise make the page require a signed-in user. Do not change anything else in the project.

`src/components/failsafe/failsafeRunner.ts`

```ts
// FAILSAFE v2 runner: drives the "failsafe" edge function one small step at a time, and builds a
// zip in the browser for backups small enough to hold in a phone's memory. No React in here.

export type Invoke = (op: string, body?: Record<string, unknown>) => Promise<any>;
export interface Progress { stage: string; done: number; total: number; line?: string }

async function retry<T>(work: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try { return await work(); } catch (error) {
      if (attempt >= attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1500 * attempt));
    }
  }
}

export async function runBackup(invoke: Invoke, options: { passphrase?: string; onProgress?: (p: Progress) => void } = {}) {
  const report = (p: Progress) => options.onProgress?.(p);
  report({ stage: "Planning and saving the schema", done: 0, total: 1 });
  const plan = await invoke("start", { passphrase: options.passphrase ?? "" });
  const parts: unknown[] = [];
  let rows = 0;
  for (let index = 0; index < plan.slices.length; index += 1) {
    const part = await retry(() => invoke("slice", { id: plan.id, index }));
    parts.push(part);
    rows += part.rows;
    report({ stage: "Copying the database", done: index + 1, total: plan.slices.length, line: `${part.schema}.${part.table}: ${part.rows} rows` });
  }
  const buckets = plan.buckets.map((b: any) => ({ id: b.id, name: b.name, public: b.public, file_size_limit: b.file_size_limit ?? null, allowed_mime_types: b.allowed_mime_types ?? null }));
  const objects: { bucket: string; path: string; size: number; mimetype: string | null; cacheControl: string | null }[] = [];
  for (const [i, bucket] of buckets.entries()) {
    const queue = [""];
    while (queue.length) {
      const prefix = queue.shift()!;
      for (let offset = 0; ; offset += 1000) {
        const { entries } = await retry(() => invoke("storage", { bucket: bucket.id, prefix, offset }));
        for (const e of entries) {
          if (e.id === null || e.id === undefined) queue.push(`${prefix}${e.name}/`);
          else objects.push({ bucket: bucket.id, path: `${prefix}${e.name}`, size: Number(e.metadata?.size ?? 0), mimetype: e.metadata?.mimetype ?? null, cacheControl: e.metadata?.cacheControl ?? null });
        }
        if (entries.length < 1000) break;
      }
    }
    report({ stage: "Listing storage", done: i + 1, total: buckets.length, line: `${bucket.id}: ${objects.filter((o) => o.bucket === bucket.id).length} files` });
  }
  const result = await invoke("finish", { id: plan.id, parts, buckets, objects });
  report({ stage: "Done", done: 1, total: 1, line: `${result.tables} tables, ${rows} rows, ${objects.length} files` });
  return { id: plan.id as string, tables: result.tables as number, rows, files: objects.length, bytes: objects.reduce((n, o) => n + o.size, 0), secretsIncluded: plan.secretsIncluded as boolean, notes: plan.notes as string[] };
}

/* ------------------------------------------------------------------ zip (store, no compression) */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; }
  return table;
})();
export function crc32(data: Uint8Array) {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function zip(entries: { name: string; data: Uint8Array }[]): Uint8Array[] {
  const out: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const enc = new TextEncoder();
  for (const entry of entries) {
    const name = enc.encode(entry.name);
    const crc = crc32(entry.data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint16(6, 0x0800, true); local.setUint16(8, 0, true);
    local.setUint32(14, crc, true); local.setUint32(18, entry.data.length, true); local.setUint32(22, entry.data.length, true); local.setUint16(26, name.length, true);
    const head = new DataView(new ArrayBuffer(46));
    head.setUint32(0, 0x02014b50, true); head.setUint16(4, 20, true); head.setUint16(6, 20, true); head.setUint16(8, 0x0800, true);
    head.setUint32(16, crc, true); head.setUint32(20, entry.data.length, true); head.setUint32(24, entry.data.length, true); head.setUint16(28, name.length, true); head.setUint32(42, offset, true);
    out.push(new Uint8Array(local.buffer), name, entry.data);
    central.push(new Uint8Array(head.buffer), name);
    offset += 30 + name.length + entry.data.length;
  }
  const size = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true); end.setUint32(12, size, true); end.setUint32(16, offset, true);
  return [...out, ...central, new Uint8Array(end.buffer)];
}

export const ZIP_LIMIT_BYTES = 1_500_000_000;

/** Fetches every file of a backup (via its short-lived links) and returns the zip parts. */
export async function buildZip(invoke: Invoke, id: string, fetcher: typeof fetch = fetch, onProgress?: (p: Progress) => void) {
  const { manifest, files, storage } = await invoke("download", { id });
  const total = Object.keys(files).length + storage.length;
  const estimate = manifest.tables.reduce((n: number, t: any) => n + t.parts.reduce((m: number, p: any) => m + p.bytes, 0), 0)
    + manifest.storage.objects.reduce((n: number, o: any) => n + o.size, 0);
  if (estimate > ZIP_LIMIT_BYTES) throw new Error(`This backup is ${(estimate / 1e9).toFixed(1)} GB, too big to zip on this device. Use "Copy Command Handler link" instead.`);
  if (total > 65000) throw new Error(`This backup has ${total} files, too many for one zip on this device. Use "Copy Command Handler link" instead.`);
  const entries: { name: string; data: Uint8Array }[] = [];
  let done = 0;
  for (const [name, url] of Object.entries(files) as [string, string][]) {
    entries.push({ name, data: new Uint8Array(await (await retry(() => fetcher(url).then((r) => { if (!r.ok) throw new Error(`${name}: ${r.status}`); return r; }))).arrayBuffer()) });
    onProgress?.({ stage: "Downloading", done: ++done, total });
  }
  for (const item of storage as { bucket: string; path: string; url: string }[]) {
    entries.push({ name: `storage/${item.bucket}/${item.path}`, data: new Uint8Array(await (await retry(() => fetcher(item.url).then((r) => { if (!r.ok) throw new Error(`${item.path}: ${r.status}`); return r; }))).arrayBuffer()) });
    onProgress?.({ stage: "Downloading", done: ++done, total });
  }
  return zip(entries);
}
```

`src/components/failsafe/FailsafePanel.tsx`

```tsx
// FAILSAFE v2 admin panel: make a complete backup of this app's backend and take it with you.
// Only admins listed in the FAILSAFE_ADMIN_EMAILS secret can use it (the edge function checks).
import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { buildZip, runBackup, type Progress } from "./failsafeRunner";

const invoke = async (op: string, body: Record<string, unknown> = {}) => {
  const { data, error } = await supabase.functions.invoke("failsafe", { body: { op, ...body } });
  if (error) {
    let message = error.message;
    try { const detail = await (error as { context?: Response }).context?.json(); if (detail?.error) message = detail.error; } catch { /* keep message */ }
    throw new Error(message);
  }
  if (data?.error) throw new Error(data.error);
  return data;
};

interface Backup { id: string; finishedAt: string | null; tables?: number; rows?: number; files?: number; secrets?: boolean }

export default function FailsafePanel() {
  const [backups, setBackups] = useState<Backup[]>([]);
  const [passphrase, setPassphrase] = useState("");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<{ id: string; url: string } | null>(null);

  const load = useCallback(async () => {
    try { setBackups((await invoke("list")).backups); setError(null); } catch (e) { setError((e as Error).message); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const onProgress = (p: Progress) => { setProgress(p); if (p.line) setLog((l) => [...l.slice(-200), p.line!]); };
  const guard = async (work: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await work(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); setProgress(null); void load(); }
  };

  const backup = () => guard(async () => {
    setLog([]);
    const result = await runBackup(invoke, { passphrase, onProgress });
    setLog((l) => [...l, `Backup ${result.id} finished: ${result.tables} tables, ${result.rows} rows, ${result.files} files${result.secretsIncluded ? ", secrets included (encrypted)" : ", no secrets (no passphrase)"}.`, ...result.notes]);
  });
  const copyLink = (id: string) => guard(async () => {
    const { url } = await invoke("link", { id });
    setLink({ id, url });
    try { await navigator.clipboard.writeText(url); } catch { /* shown below to copy by hand */ }
  });
  const download = (id: string) => guard(async () => {
    const parts = await buildZip(invoke, id, fetch, onProgress);
    const blob = new Blob(parts as BlobPart[], { type: "application/zip" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${id}.zip`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  });
  const remove = (id: string) => { if (window.confirm(`Delete backup ${id}? This cannot be undone.`)) void guard(async () => { await invoke("delete", { id }); }); };

  return (
    <div className="mx-auto max-w-2xl space-y-6 p-4">
      <div>
        <h1 className="text-2xl font-semibold">FAILSAFE</h1>
        <p className="mt-1 text-sm text-muted-foreground">A complete backup of this app's backend: every table and row, logins with passwords and passkeys, the schema (functions, triggers, security rules), storage files, scheduled jobs, Vault and secrets. Backups are kept in the private <code>failsafe-backups</code> bucket.</p>
      </div>

      <section className="space-y-3 rounded-lg border p-4">
        <h2 className="font-medium">Make a backup</h2>
        <label className="block text-sm">
          Passphrase for the secrets (8+ characters; without one, secrets are left out)
          <input type="password" className="mt-1 w-full rounded-md border bg-background px-3 py-2" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} autoComplete="new-password" />
        </label>
        <p className="text-xs text-muted-foreground">Keep the passphrase: it is needed to restore the secrets and Vault. It is not stored anywhere.</p>
        <button className="rounded-md bg-primary px-4 py-2 text-primary-foreground disabled:opacity-50" disabled={busy} onClick={backup}>{busy ? "Working…" : "Make backup"}</button>
        {progress && (
          <div className="space-y-1">
            <p className="text-sm">{progress.stage} {progress.total > 1 ? `${progress.done} of ${progress.total}` : ""}</p>
            <div className="h-2 w-full overflow-hidden rounded bg-muted"><div className="h-2 bg-primary transition-all" style={{ width: `${Math.round((progress.done / Math.max(progress.total, 1)) * 100)}%` }} /></div>
          </div>
        )}
        {log.length > 0 && <pre className="max-h-48 overflow-auto rounded bg-muted p-2 text-xs">{log.join("\n")}</pre>}
      </section>

      {error && <p className="rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-700">{error}</p>}

      {link && (
        <section className="space-y-2 rounded-lg border p-4">
          <h2 className="font-medium">Command Handler link for {link.id}</h2>
          <p className="text-sm text-muted-foreground">Copied. Paste it into Command Handler (Database → Download link). It works for 7 days.</p>
          <textarea readOnly className="h-24 w-full rounded-md border bg-background p-2 font-mono text-xs" value={link.url} onFocus={(e) => e.currentTarget.select()} />
        </section>
      )}

      <section className="space-y-3 rounded-lg border p-4">
        <h2 className="font-medium">Backups</h2>
        {backups.length === 0 && <p className="text-sm text-muted-foreground">None yet.</p>}
        <ul className="space-y-3">
          {backups.map((b) => (
            <li key={b.id} className="rounded-md border p-3">
              <p className="font-mono text-sm">{b.id}</p>
              <p className="text-xs text-muted-foreground">{b.finishedAt ? `${new Date(b.finishedAt).toLocaleString()}, ${b.tables} tables, ${b.rows} rows, ${b.files} files, ${b.secrets ? "secrets included" : "no secrets"}` : "Not finished"}</p>
              {b.finishedAt && (
                <div className="mt-2 flex flex-wrap gap-2">
                  <button className="rounded-md border px-3 py-1.5 text-sm disabled:opacity-50" disabled={busy} onClick={() => copyLink(b.id)}>Copy Command Handler link</button>
                  <button className="rounded-md border px-3 py-1.5 text-sm disabled:opacity-50" disabled={busy} onClick={() => download(b.id)}>Download zip</button>
                  <button className="rounded-md border px-3 py-1.5 text-sm text-red-600 disabled:opacity-50" disabled={busy} onClick={() => remove(b.id)}>Delete</button>
                </div>
              )}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
```
