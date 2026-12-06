import { OwnBackendCard } from './AddProject';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, get, pollJob, post, put } from '../api';
import { useWorkspace } from '../store';
import { Icon } from '../icons';
import { useApproval } from './ui';
import { Failsafe } from './Failsafe';

export function Database() {
  const { projectId, notify, project } = useWorkspace();
  const { ask, element } = useApproval();
  const [info, setInfo] = useState<any>(null);
  const [form, setForm] = useState({ url: '', serviceKey: '', dbUrl: '' });
  const [uploading, setUploading] = useState(false);
  const [link, setLink] = useState('');
  const [passphrases, setPassphrases] = useState<Record<string, string>>({});
  const [fetching, setFetching] = useState(false);
  const [job, setJob] = useState<{ label: string; log: string[]; status: string } | null>(null);
  const [verify, setVerify] = useState<any[] | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    if (!projectId) return;
    try {
      const result = await get(`/api/v1/projects/${projectId}/database`);
      setInfo(result);
      setForm((current) => ({ ...current, url: current.url || result.target.url || '' }));
    } catch (error) {
      notify((error as Error).message, 'error');
    }
  }, [projectId, notify]);
  useEffect(() => void load(), [load]);

  if (!info) return <p className="muted pad">Reading the database setup…</p>;
  const detected = info.detected;
  const ready = Boolean(info.target.url);

  async function saveTarget() {
    try {
      const body: Record<string, string> = {};
      if (form.url) body.url = form.url;
      if (form.serviceKey) body.serviceKey = form.serviceKey;
      if (form.dbUrl) body.dbUrl = form.dbUrl;
      setInfo(await put(`/api/v1/projects/${projectId}/database/target`, body));
      setForm((current) => ({ ...current, serviceKey: '', dbUrl: '' }));
      notify('Target saved. Keys are stored encrypted on the dev machine.', 'success');
    } catch (error) {
      notify((error as Error).message, 'error');
    }
  }

  async function upload(file: File) {
    setUploading(true);
    try {
      await api('POST', `/api/v1/projects/${projectId}/database/sources`, file, { headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': file.name } });
      await load();
    } catch (error) {
      notify((error as Error).message, 'error');
    } finally {
      setUploading(false);
    }
  }

  async function fetchLink() {
    if (!link.trim()) return;
    setFetching(true);
    const label = 'Download to the server';
    try {
      const { jobId } = await post(`/api/v1/projects/${projectId}/database/sources/from-link`, { url: link.trim() });
      setLink('');
      setJob({ label, log: [], status: 'running' });
      const result = await pollJob(jobId, (current) => setJob({ label, log: current.log.slice(-30), status: current.status }));
      notify(result.status === 'succeeded' ? 'Backup downloaded and checked' : `Download failed: ${result.error}`, result.status === 'succeeded' ? 'success' : 'error');
      await load();
    } catch (error) {
      notify((error as Error).message, 'error');
    } finally {
      setFetching(false);
    }
  }

  const step = (name: string, label: string, sourceId: string | null) =>
    ask({
      title: label,
      approvalPath: `/api/v1/projects/${projectId}/database/steps/${name}/approval`,
      approvalBody: { sourceId },
      actionLabel: label,
      danger: true,
      run: async (approvalId, confirm) => {
        const { jobId } = await post(`/api/v1/projects/${projectId}/database/steps/${name}`, { approvalId, confirm, sourceId });
        setJob({ label, log: [], status: 'running' });
        const result = await pollJob(jobId, (current) => setJob({ label, log: current.log.slice(-30), status: current.status }));
        notify(result.status === 'succeeded' ? `${label}: done` : `${label} failed: ${result.error}`, result.status === 'succeeded' ? 'success' : 'error');
      },
    }).catch((error) => notify((error as Error).message, 'error'));

  return (
    <div className="database">
      <section className="ship-step">
        <h3><Icon name="database" size={16} /> Current backend</h3>
        {detected ? (
          <dl className="kv">
            <dt>Supabase project</dt><dd><code>{detected.projectRef ?? 'not in supabase/config.toml'}</code>{info.lovable ? ', built with Lovable' : ''}</dd>
            <dt>Migrations</dt><dd>{detected.migrations.length} in <code>supabase/migrations</code></dd>
            <dt>Edge functions</dt><dd>{detected.functions.length ? detected.functions.join(', ') : 'none'}</dd>
            <dt>App reads</dt><dd>{detected.clientEnvNames.length ? detected.clientEnvNames.map((name: string) => <code key={name}>{name} </code>) : 'no Supabase env names found'}</dd>
          </dl>
        ) : (
          <p className="muted small">No Supabase backend found in this repository.</p>
        )}
      </section>

      <section className="ship-step">
        <h3><Icon name="lock" size={16} /> Target: a Supabase project you own</h3>
        <div className="form-grid">
          <label className="field"><span>Project URL</span><input value={form.url} placeholder="https://yourref.supabase.co" onChange={(e) => setForm({ ...form, url: e.target.value })} autoCapitalize="off" /></label>
          <label className="field"><span>Service role key {info.target.serviceKey.set && <em className="muted">saved</em>}</span><input type="password" value={form.serviceKey} placeholder={info.target.serviceKey.set ? 'Leave empty to keep' : 'For FAILSAFE restores'} onChange={(e) => setForm({ ...form, serviceKey: e.target.value })} autoComplete="off" /></label>
          <label className="field"><span>Database connection string {info.target.dbUrl.set && <em className="muted">saved</em>}</span><input type="password" value={form.dbUrl} placeholder={info.target.dbUrl.set ? 'Leave empty to keep' : 'postgresql://postgres:…@db.yourref.supabase.co:5432/postgres'} onChange={(e) => setForm({ ...form, dbUrl: e.target.value })} autoComplete="off" /></label>
        </div>
        <div className="row-actions"><button className="btn primary" onClick={() => void saveTarget()}>Save target</button></div>
      </section>

      <Failsafe onDatabaseChanged={() => void load()} restore={(sourceId) => step('restore_pgdump', 'Restore into target', sourceId)} />

      {project && <OwnBackendCard project={project} />}

      <section className="ship-step">
        <h3><Icon name="upload" size={16} /> Backups to bring over</h3>
        <p className="muted small">Lovable's database export (a pg_dump file from Database → Settings → Export data), a FAILSAFE backup (the Command Handler link or zip from the app's FAILSAFE page) or an older FAILSAFE recovery set (.zip). For big files, paste the download link: the server fetches it directly, so nothing large goes through your phone. Files stay on the server.</p>
        <label className="field"><span>Download link</span><input value={link} placeholder="https://… (copy the export's download link)" onChange={(e) => setLink(e.target.value)} autoCapitalize="off" autoCorrect="off" inputMode="url" /></label>
        <input ref={fileInput} type="file" hidden onChange={(e) => { const file = e.target.files?.[0]; if (file) void upload(file); e.target.value = ''; }} />
        <div className="row-actions">
          <button className="btn primary" disabled={fetching || !link.trim()} onClick={() => void fetchLink()}>{fetching ? 'Downloading…' : 'Download to server'}</button>
          <button className="btn" disabled={uploading} onClick={() => fileInput.current?.click()}>{uploading ? 'Uploading…' : 'Upload a file instead'}</button>
        </div>
        <ul className="source-list">
          {info.sources.map((source: any) => (
            <li key={source.id}>
              <div className="source-head">
                <strong>{source.kind === 'failsafe2' ? source.label : source.filename}</strong>
                <span className="muted small">{source.kind === 'pgdump' ? `Lovable export (pg_dump${source.unpackedFrom ? ', unwrapped from ' + source.unpackedFrom.filename : ''})` : source.kind === 'failsafe' ? 'FAILSAFE recovery set' : source.kind === 'failsafe2' ? 'FAILSAFE backup' : source.kind === 'failsafe-plan' ? 'FAILSAFE download plan' : source.kind}, {source.bytes >= 1073741824 ? `${(source.bytes / 1073741824).toFixed(2)} GB` : `${(source.bytes / 1048576).toFixed(1)} MB`}</span>
              </div>
              {source.inspection && (
                <div className={`inspection ${source.inspection.ok ? 'ok' : 'bad'}`}>
                  {source.inspection.error && <p>{source.inspection.error}</p>}
                  {source.kind === 'pgdump' && source.inspection.ok && (
                    <p>{Object.entries(source.inspection.tableDataBySchema ?? {}).map(([schema, count]) => `${schema}: ${count} tables`).join(', ')}{source.inspection.hasAuthUsers ? '. Includes auth users.' : '. No auth users.'}</p>
                  )}
                  {source.kind === 'failsafe' && (
                    <p>{source.inspection.tables?.length ?? 0} tables, {source.inspection.totalRows ?? '?'} rows. {source.inspection.filesVerified} files verified{source.inspection.filesMissingOrAltered ? `, ${source.inspection.filesMissingOrAltered} missing or altered` : ''}.</p>
                  )}
                  {source.kind === 'failsafe2' && (
                    <>
                      <p>{source.inspection.tables?.length ?? 0} tables, {source.inspection.totalRows ?? 0} rows{source.inspection.authTables?.length ? ` (logins: ${source.inspection.authTables.join(', ')})` : ''}. {source.inspection.buckets} bucket(s), {source.inspection.storageFiles} file(s). {source.inspection.secretsIncluded ? `${source.inspection.secretNames.length} secrets and ${source.inspection.vaultNames.length} Vault entries, locked with the backup's passphrase.` : 'No secrets (made without a passphrase).'}</p>
                      {source.inspection.ok ? <p className="muted small">Every part matches its SHA-256. Made {new Date(source.inspection.finishedAt).toLocaleString()} from {source.inspection.source?.ref}.</p> : <p>{(source.inspection.problems ?? []).join('; ')}</p>}
                      {(source.inspection.notes ?? []).map((note: string) => <p key={note} className="muted small">{note}</p>)}
                    </>
                  )}
                  {source.kind === 'failsafe-plan' && <p>This is a FAILSAFE download plan. Run its fetch-all script first, then zip the folder and upload that.</p>}
                  {source.inspection.note && <p className="muted small">{source.inspection.note}</p>}
                </div>
              )}
              <div className="row-actions">
                {source.kind === 'pgdump' && <button className="btn danger-outline" disabled={!ready || !source.inspection?.ok} onClick={() => void step('restore_pgdump', 'Restore Lovable export', source.id)}>Restore into target</button>}
                {source.kind === 'failsafe2' && (
                  <>
                    <button className="btn danger-outline" disabled={!ready || !source.inspection?.ok} onClick={() => void step('restore_failsafe2', 'Restore FAILSAFE backup', source.id)}>Restore into target</button>
                    {source.inspection?.secretsIncluded && <input type="password" className="inline-input" placeholder="Backup passphrase" value={passphrases[source.id] ?? ''} onChange={(e) => setPassphrases({ ...passphrases, [source.id]: e.target.value })} autoComplete="off" />}
                    <button className="btn" onClick={async () => {
                      try {
                        const result = await post(`/api/v1/projects/${projectId}/database/sources/${source.id}/use`, { passphrase: passphrases[source.id] ?? '' });
                        notify(`Ready in the FAILSAFE section: ${result.files} file(s)${result.unlocked ? `, ${result.secrets} secret(s), ${result.vault} Vault entr${result.vault === 1 ? 'y' : 'ies'}` : ''}. Restore again to recreate Vault.`, 'success');
                        await load();
                      } catch (error) { notify((error as Error).message, 'error'); }
                    }}>Use for storage and secrets</button>
                  </>
                )}
                {source.kind === 'failsafe' && (
                  <>
                    <button className="btn" disabled={!ready || !detected?.migrations?.length} onClick={() => void step('apply_migrations', 'Apply migrations', null)}>1. Apply migrations</button>
                    <button className="btn danger-outline" disabled={!ready || !source.inspection?.ok} onClick={() => void step('restore_failsafe', 'Restore rows with FAILSAFE', source.id)}>2. Restore rows</button>
                    <button className="btn" disabled={!ready} onClick={async () => { try { setVerify((await post(`/api/v1/projects/${projectId}/database/verify`, { sourceId: source.id })).tables); } catch (error) { notify((error as Error).message, 'error'); } }}>3. Verify counts</button>
                  </>
                )}
                <button className="btn ghost small" onClick={async () => { await api('DELETE', `/api/v1/projects/${projectId}/database/sources/${source.id}`); await load(); }}>Remove</button>
              </div>
            </li>
          ))}
        </ul>
        {!ready && info.sources.length > 0 && <p className="muted small">Save a target project before restoring.</p>}
      </section>

      {verify && (
        <section className="ship-step">
          <h3>Row counts on the target</h3>
          <ul className="verify-list">
            {verify.map((row) => <li key={row.table} className={row.ok ? 'ok' : 'bad'}><code>{row.table}</code> {row.actual ?? '?'} of {row.expected}</li>)}
          </ul>
        </section>
      )}

      {job && (
        <section className="ship-step">
          <h3>{job.label}: {job.status}</h3>
          <pre className="job-log">{job.log.join('\n')}</pre>
        </section>
      )}

      <section className="ship-step muted small">
        <p>After the data is in, switch the app over in Build mode, for example: “Point the Supabase client at the new project using env variables.” Storage files and edge function secrets are moved separately.</p>
        <p>Tools on the dev machine: pg_restore {info.tools.pg_restore ? 'found' : 'missing'}, psql {info.tools.psql ? 'found' : 'missing'}, unzip {info.tools.unzip ? 'found' : 'missing'}.</p>
      </section>
      {element}
    </div>
  );
}
