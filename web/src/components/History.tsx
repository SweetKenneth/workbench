import { useEffect, useState } from 'react';
import { get, post } from '../api';
import { useWorkspace } from '../store';
import { Icon } from '../icons';
import { DiffView } from './DiffView';
import { timeAgo } from './ui';

interface Checkpoint {
  sha: string;
  shortSha: string;
  message: string;
  authorName: string;
  committedAt: string;
  filesChanged: string[];
}

export function History({ compact, onOpenDiff }: { compact?: boolean; onOpenDiff?: () => void }) {
  const { projectId, revision, notify, run, git } = useWorkspace();
  const [items, setItems] = useState<Checkpoint[]>([]);
  const [head, setHead] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [diff, setDiff] = useState<{ diff: string; truncated: boolean } | null>(null);

  useEffect(() => {
    if (!projectId) return;
    get(`/api/v1/projects/${projectId}/checkpoints`)
      .then((result) => {
        setItems(result.checkpoints ?? []);
        setHead(result.headSha ?? null);
      })
      .catch(() => setItems([]));
  }, [projectId, revision]);

  useEffect(() => {
    if (!projectId || !open || compact) return;
    setDiff(null);
    get(`/api/v1/projects/${projectId}/checkpoints/${open}/diff`).then(setDiff).catch((error) => notify((error as Error).message, 'error'));
  }, [projectId, open, compact, notify]);

  async function restore(item: Checkpoint) {
    if (!projectId) return;
    if (!window.confirm(`Restore the files to checkpoint ${item.shortSha}? This adds a new commit; nothing is deleted from history.`)) return;
    try {
      await post(`/api/v1/projects/${projectId}/checkpoints/restore`, { sha: item.sha });
      notify(`Restored ${item.shortSha}`, 'success');
    } catch (error) {
      notify((error as Error).message, 'error');
    }
  }

  const base = git?.mergeBase;
  return (
    <div className={`history${compact ? ' compact' : ''}`}>
      <ol className="timeline">
        {items.map((item) => {
          const isBase = base && item.sha === base;
          return (
            <li key={item.sha} className={`${item.sha === head ? 'head' : ''}${isBase ? ' base' : ''}`}>
              <button className="tl-row" onClick={() => (compact ? (setOpen(item.sha), onOpenDiff?.()) : setOpen(open === item.sha ? null : item.sha))}>
                <span className="tl-dot" aria-hidden="true" />
                <span className="tl-main">
                  <span className="tl-msg">{item.message}</span>
                  <span className="tl-meta">
                    <code>{item.shortSha}</code> {item.authorName}, {timeAgo(item.committedAt)}
                    {item.sha === head ? ', current' : ''}
                    {isBase ? `, branched from ${git?.base}` : ''}
                  </span>
                </span>
              </button>
              {!compact && open === item.sha && (
                <div className="tl-detail">
                  <div className="tl-actions">
                    {item.sha !== head && <button className="btn small" disabled={Boolean(run)} onClick={() => void restore(item)}><Icon name="history" size={14} /> Restore this checkpoint</button>}
                    <span className="muted small">{item.filesChanged.length} file{item.filesChanged.length === 1 ? '' : 's'}</span>
                  </div>
                  {diff ? <DiffView diff={diff.diff} truncated={diff.truncated} /> : <p className="muted small">Loading diff…</p>}
                </div>
              )}
            </li>
          );
        })}
      </ol>
      {items.length === 0 && <p className="muted small pad">No checkpoints yet.</p>}
    </div>
  );
}
