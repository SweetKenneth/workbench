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
