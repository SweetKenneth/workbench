import { useEffect, useRef, useState } from 'react';
import { get } from '../api';
import { useWorkspace } from '../store';

export function Logs() {
  const { projectId, jobs, preview, previewErrors } = useWorkspace();
  const [lines, setLines] = useState<string[]>([]);
  const [source, setSource] = useState<'preview' | 'jobs'>('preview');
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!projectId || source !== 'preview') return;
    let stop = false;
    const load = async () => {
      try {
        const result = await get(`/api/v1/projects/${projectId}/preview/logs`);
        if (!stop) setLines(Array.isArray(result.logs) ? result.logs : Array.isArray(result) ? result : []);
      } catch {
        /* keep last */
      }
    };
    void load();
    const timer = setInterval(load, preview.status === 'running' || preview.status === 'starting' ? 3000 : 10000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [projectId, source, preview.status]);

  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' });
  }, [lines, jobs]);
  const jobList = Object.values(jobs).reverse();

  return (
    <div className="logs">
      <div className="panel-bar">
        <div className="segmented small" role="radiogroup" aria-label="Log source">
          <button role="radio" aria-checked={source === 'preview'} className={source === 'preview' ? 'on' : ''} onClick={() => setSource('preview')}>Dev server</button>
          <button role="radio" aria-checked={source === 'jobs'} className={source === 'jobs' ? 'on' : ''} onClick={() => setSource('jobs')}>Jobs{jobList.length ? ` (${jobList.length})` : ''}</button>
        </div>
        {previewErrors.length > 0 && <span className="bad small">{previewErrors.length} preview error{previewErrors.length === 1 ? '' : 's'}</span>}
      </div>
      <div className="terminal" role="log">
        {source === 'preview' ? (
          lines.length ? lines.map((line, index) => <div key={index} className={/error|failed|ERR!/i.test(line) ? 'err' : ''}>{line}</div>) : <div className="muted">No dev server output yet. Open Preview to start the app, and anything it prints shows up here.</div>
        ) : jobList.length ? (
          jobList.map((job) => (
            <div key={job.id} className="job-block">
              <div className={`job-title ${job.status}`}>{job.kind}: {job.status}{job.error ? `, ${job.error}` : ''}</div>
              {job.log.map((line, index) => <div key={index}>{line}</div>)}
            </div>
          ))
        ) : (
          <div className="muted">Imports, pushes, deploys and database steps log here.</div>
        )}
        <div ref={end} />
      </div>
    </div>
  );
}
