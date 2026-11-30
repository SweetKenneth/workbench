import { useEffect, useState } from 'react';
import { get, pollJob, post } from '../api';
import { useWorkspace } from '../store';
import { Icon } from '../icons';
import { timeAgo, useApproval } from './ui';

export function Ship() {
  const { projectId, project, git, refreshGit, notify, status, revision, run, refreshProject } = useWorkspace();
  const { ask, element } = useApproval();
  const [vercel, setVercel] = useState<any>(null);
  const [vercelProjects, setVercelProjects] = useState<any[] | null>(null);
  const [lastPush, setLastPush] = useState<any>(null);
  const [jobLog, setJobLog] = useState<string[]>([]);
  const [busy, setBusy] = useState('');
  const [prTitle, setPrTitle] = useState('');

  useEffect(() => {
    if (!projectId) return;
    get(`/api/v1/projects/${projectId}/vercel`).then(setVercel).catch(() => setVercel(null));
  }, [projectId, revision]);

  if (!project) return null;
  if (project.source !== 'github' || !project.repo) {
    return <p className="muted pad">Shipping works for projects imported from GitHub.</p>;
  }

  const runJob = async (jobId: string, label: string) => {
    setBusy(label);
    setJobLog([]);
    const job = await pollJob(jobId, (current) => setJobLog(current.log.slice(-12)));
    setBusy('');
    await refreshGit();
    if (job.status === 'succeeded') notify(`${label} finished`, 'success');
    else notify(`${label} failed: ${job.error}`, 'error');
    return job;
  };

  const push = () =>
    ask({
      title: 'Push working branch',
      approvalPath: `/api/v1/projects/${projectId}/git/push/approval`,
      actionLabel: 'Push',
      run: async (approvalId, confirm) => {
        const { jobId } = await post(`/api/v1/projects/${projectId}/git/push`, { approvalId, confirm });
        const job = await runJob(jobId, 'Push');
        if (job.status === 'succeeded') setLastPush(job.result);
      },
    }).catch((error) => notify((error as Error).message, 'error'));

  const deploy = (target: 'preview' | 'production') =>
    ask({
      title: target === 'production' ? 'Deploy to production' : 'Deploy a preview',
      approvalPath: `/api/v1/projects/${projectId}/vercel/deploy/approval`,
      approvalBody: { target },
      actionLabel: target === 'production' ? 'Deploy to production' : 'Deploy preview',
      danger: target === 'production',
      run: async (approvalId, confirm) => {
        const { jobId } = await post(`/api/v1/projects/${projectId}/vercel/deploy`, { approvalId, confirm, target });
        await runJob(jobId, target === 'production' ? 'Production deploy' : 'Preview deploy');
        setVercel(await get(`/api/v1/projects/${projectId}/vercel`));
      },
    }).catch((error) => notify((error as Error).message, 'error'));

  const pushed = git && git.upstream && git.unpushed === 0;
  const vercelConnected = status?.connections?.vercel?.set;
  const githubConnected = status?.connections?.github?.set;

  return (
    <div className="ship">
      <section className="ship-step">
        <h3><Icon name="branch" size={16} /> Branch</h3>
        {git ? (
          <dl className="kv">
            <dt>Working branch</dt><dd><code>{git.branch}</code>{git.isProtected && <span className="bad small"> protected</span>}</dd>
            <dt>Base</dt><dd><code>{git.base ?? project.repo.defaultBranch}</code>, {git.ahead} commit{git.ahead === 1 ? '' : 's'} ahead{git.behind ? `, ${git.behind} behind` : ''}</dd>
            <dt>On GitHub</dt><dd>{git.upstream ? (git.unpushed ? `${git.unpushed} commit(s) not pushed yet` : 'Up to date') : 'Not pushed yet'}</dd>
          </dl>
        ) : <p className="muted">Reading git status…</p>}
        <div className="row-actions">
          <button className="btn primary" disabled={!git || git.isProtected || git.ahead === 0 || Boolean(busy) || Boolean(run) || !githubConnected} onClick={() => void push()}>
            <Icon name="upload" size={15} /> Push branch
          </button>
          <button
            className="btn"
            disabled={Boolean(busy) || Boolean(run)}
            onClick={async () => {
              const label = window.prompt('Name the new working branch', 'next-change');
              if (label === null) return;
              try {
                const result = await post(`/api/v1/projects/${projectId}/git/branch`, { label });
                notify(`Started ${result.branch} from ${result.from}`, 'success');
                await refreshGit();
                await refreshProject();
              } catch (error) {
                notify((error as Error).message, 'error');
              }
            }}
          >
            New working branch
          </button>
        </div>
        {!githubConnected && <p className="muted small">Connect GitHub in Settings to push.</p>}
        <p className="muted small">Pushes never force and never touch {project.repo.defaultBranch}. Merging happens on GitHub.</p>
        {lastPush?.compareUrl && <a className="link" href={lastPush.compareUrl} target="_blank" rel="noreferrer">Compare on GitHub</a>}
      </section>

      <section className="ship-step">
        <h3><Icon name="github" size={16} /> Pull request</h3>
        <div className="inline-form">
          <input placeholder="Pull request title" value={prTitle} onChange={(e) => setPrTitle(e.target.value)} />
          <button
            className="btn"
            disabled={!pushed || !prTitle.trim() || Boolean(busy)}
            onClick={async () => {
              try {
                const pr = await post(`/api/v1/projects/${projectId}/git/pull-request`, { title: prTitle.trim(), body: '' });
                notify(`Draft pull request #${pr.number} ready`, 'success');
                window.open(pr.url, '_blank', 'noopener');
              } catch (error) {
                notify((error as Error).message, 'error');
              }
            }}
          >
            Open draft PR
          </button>
        </div>
        {!pushed && <p className="muted small">Push the branch first.</p>}
      </section>

      <section className="ship-step">
        <h3><Icon name="ship" size={16} /> Vercel</h3>
        {!vercelConnected ? (
          <p className="muted small">Connect Vercel in Settings to deploy previews from your working branch.</p>
        ) : !vercel?.linked ? (
          <div>
            <p className="muted small">Link this project to the Vercel project that builds {project.repo.fullName}.</p>
            <div className="row-actions">
              <button className="btn" onClick={async () => setVercelProjects((await get('/api/v1/vercel/projects')).projects)}>Choose a Vercel project</button>
            </div>
            {vercelProjects && (
              <ul className="pick-list">
                {vercelProjects.map((item) => (
                  <li key={item.id}>
                    <button
                      onClick={async () => {
                        try {
                          await post(`/api/v1/projects/${projectId}/vercel/link`, { projectId: item.id });
                          setVercel(await get(`/api/v1/projects/${projectId}/vercel`));
                          await refreshProject();
                        } catch (error) {
                          notify((error as Error).message, 'error');
                        }
                      }}
                    >
                      {item.name} <span className="muted small">{item.link?.repo ? `${item.link.org}/${item.link.repo}` : 'no Git link'}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : (
          <div>
            <p className="small">Linked to <strong>{vercel.linked.projectName}</strong></p>
            <div className="row-actions">
              <button className="btn primary" disabled={!pushed || Boolean(busy)} onClick={() => void deploy('preview')}>Deploy preview</button>
              <button className="btn danger-outline" disabled={Boolean(busy)} onClick={() => void deploy('production')}>Production…</button>
            </div>
            {!pushed && <p className="muted small">Vercel builds what is on GitHub, so push first.</p>}
            <ul className="deploy-list">
              {(vercel.deployments ?? []).slice(0, 8).map((d: any) => (
                <li key={d.id}>
                  <span className={`state s-${String(d.state).toLowerCase()}`}>{d.state}</span>
                  <span className="deploy-ref">{d.target === 'production' ? 'production' : d.ref ?? 'preview'}</span>
                  {d.url && <a href={d.url} target="_blank" rel="noreferrer">{d.url.replace('https://', '')}</a>}
                  <span className="muted small">{timeAgo(new Date(d.createdAt).toISOString())}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>

      {busy && (
        <section className="ship-step">
          <h3>{busy}…</h3>
          <pre className="job-log">{jobLog.join('\n')}</pre>
        </section>
      )}
      {element}
    </div>
  );
}
