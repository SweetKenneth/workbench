import { useCallback, useEffect, useState } from 'react';
import { del, get, pollJob, post, put } from '../api';
import { useWorkspace } from '../store';
import { Icon } from '../icons';
import { useApproval } from './ui';

type Info = any;

/**
 * FAILSAFE capture: takes everything out of a Lovable Cloud app (database, logins, storage files,
 * secrets, Vault, API map) and moves it into the owner's Supabase project, one approved step at a time.
 */
export function Failsafe({ onDatabaseChanged, restore }: { onDatabaseChanged: () => void; restore: (sourceId: string) => void }) {
  const { projectId, notify } = useWorkspace();
  const { ask, element } = useApproval();
  const [info, setInfo] = useState<Info | null>(null);
  const [link, setLink] = useState('');
  const [token, setToken] = useState('');
  const [job, setJob] = useState<{ label: string; log: string[]; status: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [fnPicked, setFnPicked] = useState<Set<string>>(new Set());
  const [verified, setVerified] = useState<any[] | null>(null);
  const [showPrompt, setShowPrompt] = useState(false);
  const [kit, setKit] = useState<{ prompts: string[]; wireUpPrompt: string } | null>(null);
  const [kitCommit, setKitCommit] = useState<string | null>(null);

  const apply = useCallback((next: Info) => {
    setInfo(next);
    setLink((current) => current || next.session?.functionUrl || '');
    if (next.read) setPicked((current) => (current.size ? current : new Set(next.read.secretNames.filter((name: string) => !next.read.lovableOnly.includes(name)))));
    setFnPicked((current) => (current.size ? current : new Set(next.functions.map((fn: any) => fn.name))));
  }, []);
  const load = useCallback(async () => {
    if (!projectId) return;
    try { apply(await get(`/api/v1/projects/${projectId}/capture`)); } catch (error) { notify((error as Error).message, 'error'); }
  }, [projectId, notify, apply]);
  useEffect(() => void load(), [load]);
  useEffect(() => { get('/api/v1/failsafe-kit').then(setKit).catch(() => undefined); }, []);
  if (!info) return null;

  const base = `/api/v1/projects/${projectId}/capture`;
  const active = Boolean(info.session?.active);
  const read = info.read;

  async function runJob(label: string, start: () => Promise<{ jobId: string }>) {
    setBusy(true);
    try {
      const { jobId } = await start();
      setJob({ label, log: [], status: 'running' });
      const result = await pollJob(jobId, (current) => setJob({ label, log: current.log.slice(-40), status: current.status }));
      notify(result.status === 'succeeded' ? `${label}: done` : `${label} failed: ${result.error}`, result.status === 'succeeded' ? 'success' : 'error');
      await load();
      onDatabaseChanged();
    } catch (error) {
      notify((error as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }
  const approved = (what: 'secrets' | 'storage' | 'functions', label: string, names?: string[]) =>
    ask({
      title: label,
      approvalPath: `${base}/${what}/approval`,
      approvalBody: { names },
      actionLabel: label,
      danger: true,
      run: (approvalId, confirm) => runJob(label, () => post(`${base}/${what}`, { approvalId, confirm, names })),
    }).catch((error) => notify((error as Error).message, 'error'));

  const copy = async (text: string, what: string) => {
    try { await navigator.clipboard.writeText(text); notify(`${what} copied`, 'success'); } catch { setShowPrompt(true); }
  };
  const toggle = (set: Set<string>, setter: (next: Set<string>) => void, name: string) => {
    const next = new Set(set);
    if (next.has(name)) next.delete(name); else next.add(name);
    setter(next);
  };
  const gb = (bytes: number) => (bytes >= 1073741824 ? `${(bytes / 1073741824).toFixed(2)} GB` : `${(bytes / 1048576).toFixed(1)} MB`);

  return (
    <>
    <section className="ship-step failsafe">
      <h3><Icon name="database" size={16} /> FAILSAFE kit: install it in the app</h3>
      <p className="muted small">Gives the app its own FAILSAFE page (/admin/failsafe) that makes a complete backup: every table and login, the schema, storage files, scheduled jobs, Vault and secrets (locked with a passphrase). From there, "Copy Command Handler link" brings the backup here; "Download zip" keeps a copy on your phone.</p>
      <p className="small">Paste these two messages into the app's chat in Lovable, one at a time:</p>
      <div className="row-actions">
        <button className="btn primary" disabled={!kit} onClick={() => kit && void copy(kit.prompts[0], 'Part 1 (backup function)')}>Copy part 1: function</button>
        <button className="btn primary" disabled={!kit} onClick={() => kit && void copy(kit.prompts[1], 'Part 2 (admin page)')}>Copy part 2: admin page</button>
      </div>
      <p className="muted small">If Lovable says a message is too long and the app syncs with GitHub: put the kit in the repository instead, push it to the app's main branch, then paste the short setup message.</p>
      <div className="row-actions">
        <button className="btn" disabled={busy} onClick={async () => { try { const r = await post(`/api/v1/projects/${projectId}/failsafe-kit/install`); setKitCommit(r.commit); notify(`Kit committed on ${r.branch}`, 'success'); } catch (error) { notify((error as Error).message, 'error'); } }}>Add kit to this repository</button>
        {(kitCommit || kit) && <button className="btn" disabled={!kit} onClick={() => kit && void copy(kit.wireUpPrompt, 'Setup message')}>Copy short setup message</button>}
      </div>
      {kitCommit && <p className="muted small">Committed {kitCommit.slice(0, 7)}. Push it and open a pull request (Ship tab), merge it into main on GitHub, let Lovable sync, then paste the setup message.</p>}
    </section>

    <section className="ship-step failsafe">
      <h3><Icon name="database" size={16} /> FAILSAFE capture: take everything, live</h3>
      <p className="muted small">Copies the whole backend out of the app from the inside: the live database (logins and passkeys included), every storage file, all secrets, Vault, and a map of every API for the agents. Nothing in Lovable is changed.</p>

      <ol className="fs-steps">
        <li className={active ? 'done' : ''}>
          <strong>Add the capture function to the app</strong>
          {!active ? (
            <div className="row-actions"><button className="btn primary" disabled={busy} onClick={async () => { try { apply(await post(`${base}/start`)); setShowPrompt(true); } catch (error) { notify((error as Error).message, 'error'); } }}>Start FAILSAFE</button></div>
          ) : (
            <>
              <p className="small">Paste this into the app's chat in Lovable. It adds a temporary, read-only function that only this Command Handler can talk to. Starting again makes a new password, so always paste the newest one.</p>
              <div className="row-actions">
                <button className="btn primary" onClick={() => void copy(info.prompt, 'Instruction')}>Copy instruction for Lovable</button>
                <button className="btn" onClick={() => setShowPrompt(!showPrompt)}>{showPrompt ? 'Hide' : 'Show'} it</button>
              </div>
              {showPrompt && <textarea className="fs-prompt" readOnly value={info.prompt} onFocus={(e) => e.currentTarget.select()} />}
              <label className="field"><span>Function link (filled in from the repository; change it if Lovable shows another)</span>
                <input value={link} onChange={(e) => setLink(e.target.value)} autoCapitalize="off" autoCorrect="off" inputMode="url" placeholder="https://yourref.supabase.co/functions/v1/failsafe-capture" />
              </label>
              {link !== info.session.functionUrl && <div className="row-actions"><button className="btn" onClick={async () => { try { apply(await put(base, { functionUrl: link })); } catch (error) { notify((error as Error).message, 'error'); } }}>Save link</button></div>}
              <p className="muted small">Session ends {new Date(info.session.expiresAt).toLocaleString()}.</p>
            </>
          )}
        </li>

        <li className={read ? 'done' : ''}>
          <strong>Read everything</strong>
          <p className="small">After Lovable says the function is deployed.</p>
          <div className="row-actions"><button className="btn primary" disabled={!active || busy} onClick={() => void runJob('Read everything', () => post(`${base}/read`))}>{read ? 'Read again' : 'Read everything'}</button></div>
          {read && (
            <dl className="kv fs-summary">
              <dt>Database</dt><dd>{read.database ? `complete copy, ${gb(read.database.bytes)}, ready to restore` : `not copied: ${read.databaseError ?? 'unknown'}`}</dd>
              <dt>Secrets</dt><dd>{read.secretNames.length}{read.lovableOnly.length ? ` (${read.lovableOnly.join(', ')} only work inside Lovable)` : ''}</dd>
              <dt>Vault</dt><dd>{read.vault ? read.vault.count : 0}</dd>
              <dt>Storage</dt><dd>{read.buckets.length} bucket(s), {read.objects} file(s), {gb(read.bytes)}</dd>
              <dt>Extensions</dt><dd>{read.extensions.join(', ') || 'none'}</dd>
              <dt>Scheduled jobs</dt><dd>{read.cron.length ? read.cron.map((job: any) => job.jobname).join(', ') : 'none'}</dd>
              <dt>API map</dt><dd>{read.apiPaths} paths, written to <code>failsafe/</code>{read.mapCommit ? ` (commit ${read.mapCommit.slice(0, 7)})` : ''}</dd>
            </dl>
          )}
        </li>

        <li>
          <strong>Supabase access token</strong> {info.accessToken.set && <em className="muted">saved</em>}
          <p className="small">Needed to copy secrets and deploy functions. Make one at supabase.com/dashboard/account/tokens. It is stored encrypted on the server.</p>
          <label className="field"><span>Token (starts with sbp_)</span><input type="password" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" placeholder={info.accessToken.set ? 'Leave empty to keep' : 'sbp_…'} /></label>
          <div className="row-actions">
            <button className="btn" disabled={!token.trim()} onClick={async () => { try { await put('/api/v1/settings/supabase-token', { token }); setToken(''); await load(); notify('Access token saved', 'success'); } catch (error) { notify((error as Error).message, 'error'); } }}>Save token</button>
            {info.accessToken.set && <button className="btn ghost" onClick={async () => { await del('/api/v1/settings/supabase-token'); await load(); }}>Remove</button>}
          </div>
        </li>

        <li className={info.copies?.restored ? 'done' : ''}>
          <strong>Restore the database</strong>
          <p className="small">Logins, every app schema, sign-up triggers, storage rules, realtime, scheduled jobs and Vault, with old addresses and keys re-pointed. Save the target above first.</p>
          <div className="row-actions"><button className="btn primary" disabled={!read?.database || busy} onClick={() => restore(read.database.sourceId)}>Restore into target</button></div>
        </li>

        <li className={info.copies?.storage ? 'done' : ''}>
          <strong>Copy storage</strong>
          {info.copies?.storage && <p className="small">Last copy: {info.copies.storage.objects} file(s), {gb(info.copies.storage.bytes)}{info.copies.storage.failed ? `, ${info.copies.storage.failed} failed` : ''}.</p>}
          <div className="row-actions">
            <button className="btn primary" disabled={!read || busy} onClick={() => approved('storage', 'Copy storage')}>Copy {read ? `${read.objects} file(s)` : 'storage'}</button>
            <button className="btn" disabled={!info.copies?.storage || busy} onClick={async () => { try { setVerified((await post(`${base}/storage/verify`)).buckets); } catch (error) { notify((error as Error).message, 'error'); } }}>Verify</button>
          </div>
          {verified && <ul className="verify-list">{verified.map((row) => <li key={row.bucket} className={row.ok ? 'ok' : 'bad'}>{row.bucket}: {row.actual} of {row.expected} file(s), {gb(row.actualBytes)}</li>)}</ul>}
        </li>

        <li className={info.copies?.secrets ? 'done' : ''}>
          <strong>Copy secrets</strong>
          {read && (
            <ul className="pick-list">
              {read.secretNames.map((name: string) => (
                <li key={name}><label><input type="checkbox" checked={picked.has(name)} onChange={() => toggle(picked, setPicked, name)} /> <code>{name}</code>{read.lovableOnly.includes(name) && <em className="muted"> Lovable only</em>}</label></li>
              ))}
            </ul>
          )}
          <div className="row-actions"><button className="btn primary" disabled={!read || !picked.size || !info.accessToken.set || busy} onClick={() => approved('secrets', 'Copy secrets', [...picked])}>{read ? `Copy ${picked.size} secret(s)` : 'Copy secrets'}</button></div>
        </li>

        <li>
          <strong>Deploy edge functions</strong>
          {info.functions.length ? (
            <ul className="pick-list">
              {info.functions.map((fn: any) => (
                <li key={fn.name}><label><input type="checkbox" checked={fnPicked.has(fn.name)} onChange={() => toggle(fnPicked, setFnPicked, fn.name)} /> <code>{fn.name}</code> <span className="muted small">{fn.verifyJwt ? 'signed-in users' : 'open'}{fn.usesLovableAi ? ', uses Lovable AI' : ''}</span></label></li>
              ))}
            </ul>
          ) : <p className="muted small">No edge functions in this repository.</p>}
          {info.functions.length > 0 && <div className="row-actions"><button className="btn primary" disabled={!fnPicked.size || !info.accessToken.set || busy} onClick={() => approved('functions', 'Deploy edge functions', [...fnPicked])}>Deploy {fnPicked.size} function(s)</button></div>}
        </li>

        <li>
          <strong>Finish</strong>
          <p className="small">When the app works on the new project, remove the capture function from Lovable and end the session (the captured keys are forgotten; the storage backup stays).</p>
          <div className="row-actions">
            <button className="btn" onClick={() => void copy(info.removePrompt, 'Removal instruction')}>Copy removal instruction</button>
            <button className="btn ghost" disabled={!info.session} onClick={async () => { try { apply(await post(`${base}/end`)); notify('Capture ended', 'success'); } catch (error) { notify((error as Error).message, 'error'); } }}>End capture</button>
          </div>
        </li>
      </ol>

      {job && (
        <div className="job">
          <p className="small"><strong>{job.label}</strong> {job.status === 'running' ? 'running…' : job.status}</p>
          <pre className="job-log">{job.log.join('\n')}</pre>
        </div>
      )}
      {element}
    </section>
    </>
  );
}
