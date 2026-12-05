import { useEffect, useRef, useState } from 'react';
import { get, post } from '../api';
import { useWorkspace } from '../store';
import { Icon } from '../icons';
import type { UpdateInfo } from '../types';
import { Mascot } from './Brand';
import { timeAgo, useApproval } from './ui';

/* Updating Command Handler from the app. The server runs a fixed root job (pull, install,
   restart); the app asks for it with a typed phrase and then follows along, including the
   minutes while it is offline rebuilding. */

const STARTED_KEY = 'wb.updateStartedFrom';

export function UpdatesCard() {
  const { update, refreshUpdate, notify } = useWorkspace();
  const { ask, element } = useApproval();
  const [checking, setChecking] = useState(false);
  if (!update) return <section className="setting-card"><p className="muted small">Reading the version…</p></section>;
  const behind = update.latest?.behind ?? 0;
  const changes = update.latest?.changes ?? [];
  return (
    <section className="setting-card update-card">
      <div className="setting-head">
        <strong>⬆️ Command Handler updates</strong>
        {behind > 0 ? <span className="pill ok">{behind} new</span> : update.latest ? <span className="pill">Up to date</span> : null}
      </div>
      {update.current && <p className="small">You're on <strong>{update.current.subject}</strong> <span className="muted">({update.current.short}, {timeAgo(update.current.date)})</span></p>}
      {update.latestError && <p className="muted small">{update.latestError}</p>}
      {behind > 0 && (
        <div className="whats-new">
          <p className="small"><strong>What's new</strong></p>
          <ul>
            {changes.slice(0, 8).map((change) => <li key={change.short}><span>{change.subject}</span></li>)}
          </ul>
          {changes.length > 8 && <p className="muted small">and {changes.length - 8} more</p>}
        </div>
      )}
      {update.enabled ? (
        <div className="row-actions">
          <button className="btn primary" onClick={async () => {
            try {
              await ask({
                title: 'Update Command Handler',
                approvalPath: '/api/v1/system/update/approval',
                actionLabel: behind ? 'Update now' : update.latest ? 'Reinstall' : 'Update',
                run: async (approvalId, confirm) => {
                  if (update.current) localStorage.setItem(STARTED_KEY, update.current.commit);
                  await post('/api/v1/system/update', { approvalId, confirm });
                  await refreshUpdate();
                },
              });
            } catch (error) {
              notify((error as Error).message, 'error');
            }
          }}>
            <Icon name="download" size={15} /> {behind ? 'Update now' : update.latest ? 'Reinstall this version' : 'Update'}
          </button>
          <button className="btn ghost small" disabled={checking} onClick={async () => { setChecking(true); await refreshUpdate(true); setChecking(false); }}>
            <Icon name="refresh" size={14} /> {checking ? 'Checking…' : 'Check again'}
          </button>
        </div>
      ) : (
        <div className="sync-alert working">
          <p><strong>One more console update turns this button on.</strong> After that, updates happen from here: Command Handler goes offline for 10 to 20 minutes while it builds, then comes back by itself.</p>
        </div>
      )}
      {element}
    </section>
  );
}

function minutes(since: string | null): string {
  if (!since) return '';
  const elapsed = Math.max(0, Math.round((Date.now() - Date.parse(since)) / 60_000));
  return elapsed < 1 ? 'just started' : `${elapsed} min so far`;
}

/** Full-screen progress while an update runs, across the restart */
export function UpdateOverlay() {
  const { update, refreshUpdate } = useWorkspace();
  const [state, setState] = useState<UpdateInfo | null>(null);
  const [offline, setOffline] = useState(false);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const startedFrom = useRef<string | null>(localStorage.getItem(STARTED_KEY));
  const job = (state ?? update)?.job;
  const running = job && (job.phase === 'requested' || job.phase === 'downloading' || job.phase === 'installing');
  const finishedHere = Boolean(startedFrom.current && job && (job.phase === 'done' || job.phase === 'failed'));
  const visible = (running || offline || finishedHere) && dismissed !== (job?.at ?? 'x');

  useEffect(() => {
    if (!running && !offline) return;
    const timer = window.setInterval(async () => {
      try {
        const next = await get<UpdateInfo>('/api/v1/system/update');
        setOffline(false);
        setState(next);
        if (next.job?.phase === 'done' || next.job?.phase === 'failed') void refreshUpdate();
      } catch {
        setOffline(true);
      }
    }, 5000);
    return () => window.clearInterval(timer);
  }, [running, offline, refreshUpdate]);

  if (!visible) return null;
  const done = job?.phase === 'done';
  const failed = job?.phase === 'failed';
  const close = () => {
    localStorage.removeItem(STARTED_KEY);
    startedFrom.current = null;
    setDismissed(job?.at ?? 'x');
  };
  const log = (state ?? update)?.log ?? [];
  return (
    <div className="update-overlay" role="dialog" aria-modal="true" aria-label="Updating Command Handler">
      <div className="update-panel">
        <Mascot size="lg" mood={done ? 'done' : failed ? 'trouble' : 'working'} emote={done ? '✅' : failed ? '⚠️' : '🔧'} />
        <h2>{done ? '✅ Updated' : failed ? '⚠️ The update stopped' : '🔧 Updating Command Handler'}</h2>
        <p className="update-message">
          {offline && !done && !failed
            ? 'Building now, so the server is offline for a bit. This screen reconnects by itself.'
            : job?.message ?? 'Starting…'}
        </p>
        {!done && !failed && <p className="muted small">{minutes(job?.startedAt ?? job?.at ?? null)}. Usually 10 to 20 minutes. You can lock your phone; nothing is lost.</p>}
        {failed && log.length > 0 && <pre className="job-log">{log.slice(-12).join('\n')}</pre>}
        {failed && <p className="small">Command Handler was started again on the version you had. The update can be tried again from Settings, or from the console with: workbench update</p>}
        {(done || failed) && (
          <div className="row-actions">
            {done ? <button className="btn primary" onClick={() => { close(); window.location.reload(); }}>Open the new version</button> : <button className="btn" onClick={close}>Close</button>}
          </div>
        )}
        {!done && !failed && <div className="update-dots" aria-hidden="true"><span /><span /><span /></div>}
      </div>
    </div>
  );
}
