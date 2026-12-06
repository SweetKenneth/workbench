import { useEffect, useMemo, useState } from 'react';
import { get, pollJob, post } from '../api';
import { useWorkspace } from '../store';
import { Dialog, timeAgo } from './ui';
import { Icon } from '../icons';

interface Repo {
  fullName: string;
  description: string | null;
  private: boolean;
  defaultBranch: string;
  pushedAt: string | null;
  language: string | null;
}

export function ImportDialog({ onClose }: { onClose: () => void }) {
  const { status, refreshProjects, selectProject, notify } = useWorkspace();
  const [repos, setRepos] = useState<Repo[] | null>(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [manual, setManual] = useState('');
  const [base, setBase] = useState('');
  const [importing, setImporting] = useState<string | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const connected = status?.connections?.github?.set;

  useEffect(() => {
    if (!connected) return;
    get('/api/v1/github/repos').then((result) => setRepos(result.repos)).catch((err) => setError((err as Error).message));
  }, [connected]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (repos ?? []).filter((repo) => !q || repo.fullName.toLowerCase().includes(q) || (repo.description ?? '').toLowerCase().includes(q));
  }, [repos, query]);

  async function start(fullName: string) {
    setImporting(fullName);
    setLog([]);
    try {
      const { jobId } = await post('/api/v1/github/import', { fullName, baseBranch: base.trim() || undefined });
      const job = await pollJob(jobId, (current) => setLog(current.log));
      if (job.status !== 'succeeded') throw new Error(job.error ?? 'Import failed');
      await refreshProjects();
      selectProject(job.result.id);
      notify(`Imported ${fullName}`, 'success');
      onClose();
    } catch (err) {
      setError((err as Error).message);
      setImporting(null);
    }
  }

  return (
    <Dialog title="Import from GitHub" onClose={importing ? () => undefined : onClose} wide>
      {importing ? (
        <div>
          <p>Importing <strong>{importing}</strong>…</p>
          <pre className="job-log">{log.join('\n')}</pre>
        </div>
      ) : (
        <>
          <p className="muted small">The repository is copied with its full history onto your server. Changes made elsewhere, like in Lovable, come in with Get latest, and Send puts your work back on main (or a pull request, if you prefer). Nothing on GitHub is ever overwritten.</p>
          {!connected && <p className="form-error small">GitHub is not connected, so only public repositories can be imported. Add a token in Settings to see your private repositories.</p>}
          {connected && (
            <label className="search wide">
              <Icon name="search" size={15} />
              <input placeholder="Search your repositories" value={query} onChange={(e) => setQuery(e.target.value)} autoFocus />
            </label>
          )}
          {error && <p className="form-error small" role="alert">{error}</p>}
          {connected && !repos && !error && <p className="muted">Loading repositories…</p>}
          <ul className="repo-list">
            {filtered.slice(0, 60).map((repo) => (
              <li key={repo.fullName}>
                <button onClick={() => void start(repo.fullName)}>
                  <span className="repo-name">{repo.fullName}{repo.private && <Icon name="lock" size={12} />}</span>
                  <span className="muted small">{[repo.language, repo.defaultBranch, repo.pushedAt ? `pushed ${timeAgo(repo.pushedAt)}` : null].filter(Boolean).join(', ')}</span>
                  {repo.description && <span className="repo-desc">{repo.description}</span>}
                </button>
              </li>
            ))}
          </ul>
          <div className="inline-form">
            <input placeholder="owner/repository" value={manual} onChange={(e) => setManual(e.target.value)} autoCapitalize="off" autoCorrect="off" />
            <input placeholder="Base branch (default)" value={base} onChange={(e) => setBase(e.target.value)} autoCapitalize="off" autoCorrect="off" />
            <button className="btn primary" disabled={!/^[\w.-]+\/[\w.-]+$/.test(manual.trim())} onClick={() => void start(manual.trim())}>Import</button>
          </div>
        </>
      )}
    </Dialog>
  );
}
