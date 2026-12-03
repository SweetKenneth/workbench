import { useEffect, useState } from 'react';
import { get } from '../api';
import { useWorkspace } from '../store';
import { editor } from '../editorStore';
import { DiffView } from './DiffView';
import { Empty } from './ui';

export function Changes() {
  const { projectId, revision, git, project } = useWorkspace();
  const [data, setData] = useState<{ diff: string; truncated: boolean; files: Array<{ path: string; status: string; additions: number; deletions: number }>; ref: string } | null>(null);
  const [error, setError] = useState('');
  const [against, setAgainst] = useState<'base' | 'head'>('base');

  useEffect(() => {
    if (!projectId) return;
    get(`/api/v1/projects/${projectId}/git/diff?against=${against === 'base' ? 'base' : 'HEAD'}`)
      .then((result) => {
        setData(result);
        setError('');
      })
      .catch((err) => setError((err as Error).message));
  }, [projectId, revision, against]);

  const totals = data?.files.reduce((acc, file) => ({ add: acc.add + file.additions, del: acc.del + file.deletions }), { add: 0, del: 0 });
  return (
    <div className="changes">
      <div className="panel-bar">
        <div className="segmented small" role="radiogroup" aria-label="Compare against">
          <button role="radio" aria-checked={against === 'base'} className={against === 'base' ? 'on' : ''} onClick={() => setAgainst('base')}>
            Since {project?.baseBranch ?? 'base'}
          </button>
          <button role="radio" aria-checked={against === 'head'} className={against === 'head' ? 'on' : ''} onClick={() => setAgainst('head')}>Uncommitted</button>
        </div>
        {data && totals && <span className="muted small">{data.files.length} file{data.files.length === 1 ? '' : 's'}, <span className="plus">+{totals.add}</span> <span className="minus">-{totals.del}</span></span>}
      </div>
      {error && <p className="form-error pad">{error}</p>}
      {data && data.files.length === 0 && (
        <Empty icon="branch" title={against === 'base' ? 'No changes on this branch yet' : 'Nothing uncommitted'}>
          {against === 'base' ? (git?.mode === 'base' ? `Everything here is already on ${project?.baseBranch ?? 'GitHub'}.` : `${git?.branch ?? 'The working branch'} matches ${project?.baseBranch ?? 'its base'}.`) : 'Every change is in a checkpoint.'}
        </Empty>
      )}
      {data && data.files.length > 0 && <DiffView diff={data.diff} truncated={data.truncated} onOpenFile={(path, line) => editor.open(path, line)} />}
    </div>
  );
}
