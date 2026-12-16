import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { pollJob, post, put } from '../api';
import { useWorkspace } from '../store';
import { Icon } from '../icons';
import { navigate, timeAgo, useApproval } from './ui';

/* One place for GitHub sync: Get latest, Send, and what to do after a conflict. Used by the Ship
   screen (full card) and by Home and Chat (one-line banner). */

type Problem = { projectId: string; code: string; message: string; files: string[] };

// The last conflict or refusal, shared between the banner and the Ship card
let problem: Problem | null = null;
const listeners = new Set<() => void>();
const setProblem = (next: Problem | null) => {
  problem = next;
  listeners.forEach((listener) => listener());
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

const changes = (n: number) => `${n} ${n === 1 ? 'change' : 'changes'}`;
const fileList = (files: string[]) => (files.length <= 2 ? files.join(' and ') : `${files.slice(0, 2).join(', ')} and ${files.length - 2} more`);

export function useSync() {
  const { projectId, project, git, run, refreshGit, notify } = useWorkspace();
  const current = useSyncExternalStore(subscribe, () => problem);
  const { ask, element } = useApproval();
  const [busy, setBusy] = useState<'' | 'pull' | 'send' | 'combine' | 'github' | 'mode' | 'cancel'>('');
  const [log, setLog] = useState<string[]>([]);
  const base = git?.base ?? project?.repo?.defaultBranch ?? 'main';
  const mode = git?.mode ?? 'base';
  const reported = current && current.projectId === projectId ? current : null;
  // Predicted conflicts matter when Send goes straight to main; with pull requests GitHub shows them on the PR
  const predicted: Problem | null = mode === 'base' && git?.conflicts?.length && projectId ? { projectId, code: 'merge_conflict', message: '', files: git.conflicts } : null;
  const shown = reported ?? predicted;
  const conflicted = shown?.code === 'merge_conflict';
  // A conflict can't outlive GitHub having nothing new; clear it once that is true
  useEffect(() => {
    if (reported?.code === 'merge_conflict' && git && git.behind === 0 && !git.merging) setProblem(null);
  }, [git, reported]);

  const finishJob = useCallback(async (jobId: string, label: '' | 'pull' | 'send' | 'github') => {
    setBusy(label);
    setLog([]);
    const job = await pollJob(jobId, (state) => setLog(state.log.slice(-8)));
    setBusy('');
    await refreshGit();
    if (job.status !== 'succeeded' && projectId) {
      setProblem({ projectId, code: job.errorCode ?? 'failed', message: job.error ?? 'Something went wrong', files: job.errorDetails?.files ?? [] });
      if (job.errorCode !== 'merge_conflict') notify(job.error ?? 'Something went wrong', 'error');
    } else {
      setProblem(null);
    }
    return job;
  }, [notify, projectId, refreshGit]);

  const pull = useCallback(async () => {
    if (!projectId) return;
    try {
      const { jobId } = await post(`/api/v1/projects/${projectId}/git/pull`, {});
      const job = await finishJob(jobId, 'pull');
      if (job.status === 'succeeded') {
        const n = job.result?.merged ?? 0;
        notify(n ? `⬇️ Brought in ${changes(n)} from GitHub` : '✓ Already up to date with GitHub', 'success');
        if (job.result?.packagesChanged) notify('📦 New packages came in. Restart the preview to install them.', 'info');
      }
    } catch (error) {
      setBusy('');
      notify((error as Error).message, 'error');
    }
  }, [finishJob, notify, projectId]);

  const send = useCallback(async () => {
    if (!projectId) return;
    try {
      await ask({
        title: mode === 'base' ? `Send to ${base}` : 'Push for a pull request',
        approvalPath: `/api/v1/projects/${projectId}/git/push/approval`,
        actionLabel: mode === 'base' ? `Send to ${base}` : 'Push',
        run: async (approvalId, confirm) => {
          const { jobId } = await post(`/api/v1/projects/${projectId}/git/push`, { approvalId, confirm });
          const job = await finishJob(jobId, 'send');
          if (job.status === 'succeeded') {
            const result = job.result ?? {};
            if (result.mode === 'branch') notify(`⬆️ Pushed ${result.branch}. Open a pull request on Ship.`, 'success');
            else notify(result.sent ? `⬆️ Sent ${changes(result.sent)} to ${base}${result.merged ? `, after bringing in ${result.merged} from GitHub` : ''}. Lovable picks it up in a moment.` : `✓ GitHub's ${base} already has everything`, 'success');
          }
        },
      });
    } catch (error) {
      notify((error as Error).message, 'error');
    }
  }, [ask, base, finishJob, mode, notify, projectId]);

  const combine = useCallback(async () => {
    if (!projectId) return;
    setBusy('combine');
    try {
      const result = await post(`/api/v1/projects/${projectId}/git/combine`, {});
      setProblem(null);
      await refreshGit();
      if (result.merged) notify('⬇️ Brought in the latest from GitHub. Nothing needed combining after all.', 'success');
      else {
        notify(`🤖 The agent is combining ${fileList(result.files)}. Send when it's done.`, 'info');
        navigate('chat');
      }
    } catch (error) {
      notify((error as Error).message, 'error');
    } finally {
      setBusy('');
    }
  }, [notify, projectId, refreshGit]);

  const useGitHubVersion = useCallback(async () => {
    if (!projectId) return;
    try {
      const { jobId } = await post(`/api/v1/projects/${projectId}/git/use-github`, {});
      const job = await finishJob(jobId, 'github');
      if (job.status === 'succeeded') notify(`✓ Now on GitHub's latest ${base}. Your earlier work is kept on ${job.result?.previous}.`, 'success');
    } catch (error) {
      notify((error as Error).message, 'error');
    }
  }, [base, finishJob, notify, projectId]);

  const cancelCombine = useCallback(async () => {
    if (!projectId) return;
    setBusy('cancel');
    try {
      await post(`/api/v1/projects/${projectId}/git/merge/abort`, {});
      await refreshGit();
      notify('Combining cancelled. Everything is back the way it was.', 'info');
    } catch (error) {
      notify((error as Error).message, 'error');
    } finally {
      setBusy('');
    }
  }, [notify, projectId, refreshGit]);

  const setMode = useCallback(async (next: 'base' | 'branch') => {
    if (!projectId) return;
    setBusy('mode');
    try {
      await put(`/api/v1/projects/${projectId}/git/mode`, { mode: next });
      setProblem(null);
      await refreshGit();
    } catch (error) {
      notify((error as Error).message, 'error');
    } finally {
      setBusy('');
    }
  }, [notify, projectId, refreshGit]);

  const toSend = (git?.ahead ?? 0);
  const unsaved = git?.uncommitted.length ?? 0;
  return {
    git, run, base, mode, busy, log, problem: shown, element,
    behind: git?.behind ?? 0, toSend, unsaved,
    canSend: Boolean(git) && !run && !busy && !git?.merging && !(conflicted && mode === 'base') && (toSend > 0 || unsaved > 0),
    canPull: Boolean(git) && !run && !busy && !git?.merging && !conflicted,
    pull, send, combine, useGitHubVersion, cancelCombine, setMode,
    dismiss: () => setProblem(null),
  };
}

/** Full GitHub card for the Ship screen */
export function SyncCard({ children }: { children?: React.ReactNode }) {
  const sync = useSync();
  const { git, base, mode, busy, problem, behind, toSend, unsaved } = sync;
  const { project, refreshGit, status } = useWorkspace();
  const githubConnected = status?.connections?.github?.set;
  if (!project?.repo) return null;
  const inSync = git && !behind && !toSend && !unsaved && !git.merging;

  return (
    <section className="ship-step sync-card">
      <h3><Icon name="github" size={16} /> GitHub</h3>
      <p className="sync-repo">{project.repo.fullName}</p>

      {git?.merging ? (
        <div className="sync-alert working">
          {sync.run ? (
            <p>🤖 The agent is combining {fileList(git.merging.length ? git.merging : ['the changed files'])} with GitHub's latest. Send when it's done.</p>
          ) : (
            <>
              <p><strong>Combining with GitHub isn't finished.</strong> {git.merging.length ? `${fileList(git.merging)} still ${git.merging.length === 1 ? 'needs' : 'need'} combining.` : ''} Ask the agent in Chat to finish, or cancel to put everything back.</p>
              <div className="row-actions">
                <button className="btn" onClick={() => navigate('chat')}><Icon name="chat" size={15} /> Open Chat</button>
                <button className="btn ghost" disabled={Boolean(busy)} onClick={() => void sync.cancelCombine()}>Cancel combining</button>
              </div>
            </>
          )}
        </div>
      ) : problem?.code === 'merge_conflict' ? (
        <div className="sync-alert">
          <p><strong>⚠️ GitHub and this workspace both changed {fileList(problem.files)}.</strong></p>
          <p className="muted small">Nothing has been changed or sent. Pick how to combine them:</p>
          <div className="sync-choices">
            <button className="btn primary" disabled={Boolean(busy) || Boolean(sync.run)} onClick={() => void sync.combine()}>
              🤖 Let the agent combine them
            </button>
            <button className="btn" disabled={Boolean(busy) || Boolean(sync.run)} onClick={() => void sync.useGitHubVersion()}>
              Use GitHub's version <span className="muted small">your work here is kept on its own branch</span>
            </button>
            {mode === 'base' && (
              <button className="btn ghost" disabled={Boolean(busy)} onClick={() => void sync.setMode('branch')}>
                Send mine as a pull request instead
              </button>
            )}
          </div>
        </div>
      ) : problem?.code === 'base_protected' ? (
        <div className="sync-alert">
          <p><strong>GitHub only takes pull requests on {base} for this repository.</strong></p>
          <div className="row-actions"><button className="btn primary" disabled={Boolean(busy)} onClick={() => void sync.setMode('branch')}>Use pull requests</button></div>
        </div>
      ) : problem?.code === 'conflict_marks' ? (
        <div className="sync-alert">
          <p><strong>{fileList(problem.files)} still {problem.files.length === 1 ? 'has' : 'have'} conflict marks.</strong> Nothing was sent. Ask the agent to finish combining, or start fresh from GitHub's version.</p>
          <div className="row-actions">
            <button className="btn" onClick={() => navigate('chat')}><Icon name="chat" size={15} /> Open Chat</button>
            <button className="btn ghost" disabled={Boolean(busy)} onClick={() => void sync.useGitHubVersion()}>Use GitHub's version</button>
          </div>
        </div>
      ) : null}

      <div className="sync-tiles" aria-live="polite">
        <div className={`sync-tile in${behind ? ' has' : ''}`}>
          <span className="sync-num">{git ? behind : '–'}</span>
          <span className="sync-label">new on GitHub</span>
        </div>
        <div className={`sync-tile out${toSend || unsaved ? ' has' : ''}`}>
          <span className="sync-num">{git ? toSend : '–'}</span>
          <span className="sync-label">{mode === 'base' ? 'ready to send' : 'not on GitHub yet'}{unsaved ? `, plus ${unsaved} unsaved ${unsaved === 1 ? 'file' : 'files'}` : ''}</span>
        </div>
      </div>
      {inSync ? (
        <p className="sync-ok">✓ GitHub's {base} has everything here.{mode === 'base' ? ' Safe to switch to Lovable: give it a moment to pull this in before you prompt there.' : ''}</p>
      ) : mode === 'base' && git && !git.merging && (toSend > 0 || unsaved > 0) ? (
        <p className="sync-hint">Send before you switch to Lovable, so it picks up from this work.</p>
      ) : null}

      <div className="sync-actions">
        <button className="btn" disabled={!sync.canPull} onClick={() => void sync.pull()}>
          <Icon name="download" size={15} /> {busy === 'pull' ? 'Getting…' : 'Get latest'}
        </button>
        {githubConnected ? (
          <button className="btn primary" disabled={!sync.canSend} onClick={() => void sync.send()}>
            <Icon name="upload" size={15} /> {busy === 'send' ? 'Sending…' : mode === 'base' ? `Send to ${base}` : 'Push branch'}
          </button>
        ) : (
          <button className="btn primary" onClick={() => navigate('connections')}><Icon name="github" size={15} /> Connect GitHub to send</button>
        )}
      </div>

      <p className="muted small sync-checked">
        {git?.fetchError ? git.fetchError : git?.lastFetchedAt ? `Checked GitHub ${timeAgo(git.lastFetchedAt)}.` : 'Not checked yet.'}{' '}
        <button className="link" onClick={() => void refreshGit(true)}>Check now</button>
      </p>

      <div className="sync-mode" role="radiogroup" aria-label="Where Send goes">
        <span className="muted small">Send goes to</span>
        <div className="segmented">
          <button role="radio" aria-checked={mode === 'base'} className={mode === 'base' ? 'on' : ''} disabled={Boolean(busy)} onClick={() => mode !== 'base' && void sync.setMode('base')}>{base}</button>
          <button role="radio" aria-checked={mode === 'branch'} className={mode === 'branch' ? 'on' : ''} disabled={Boolean(busy)} onClick={() => mode !== 'branch' && void sync.setMode('branch')}>Pull request</button>
        </div>
      </div>
      <p className="muted small">
        {mode === 'base'
          ? `Each run starts from GitHub's latest ${base}, Lovable edits included. Send puts your work straight on ${base}, so Lovable sees it too. Nothing on GitHub is ever overwritten.`
          : `Pushes go to a working branch and ${base} changes only when you merge the pull request on GitHub.`}
      </p>

      {(busy === 'pull' || busy === 'send' || busy === 'github') && sync.log.length > 0 && <pre className="job-log">{sync.log.join('\n')}</pre>}
      {children}
      {sync.element}
    </section>
  );
}

/** One line on Home and in Chat when there is something to do with GitHub */
export function SyncBanner({ compact }: { compact?: boolean }) {
  const sync = useSync();
  const { git, base, mode, busy, problem, behind, toSend } = sync;
  const { project, status } = useWorkspace();
  if (!project?.repo || !git) return null;
  const githubConnected = status?.connections?.github?.set;

  let body: React.ReactNode = null;
  if (git.merging && !sync.run) {
    body = <><span>⚠️ Combining with GitHub isn't finished.</span><button className="btn small" onClick={() => navigate('ship')}>Open</button></>;
  } else if (problem?.code === 'merge_conflict' || problem?.code === 'conflict_marks') {
    body = <><span>⚠️ GitHub and this workspace both changed {fileList(problem.files)}.</span><button className="btn small primary" onClick={() => navigate('ship')}>Fix it</button></>;
  } else if (behind > 0 && !sync.run) {
    body = <><span>⬇️ GitHub has {changes(behind)} you don't have yet.</span><button className="btn small primary" disabled={!sync.canPull} onClick={() => void sync.pull()}>{busy === 'pull' ? 'Getting…' : 'Get them'}</button></>;
  } else if (!compact && toSend > 0 && !sync.run && githubConnected && mode === 'base') {
    body = <><span>⬆️ {changes(toSend)} not on GitHub yet.</span><button className="btn small primary" disabled={!sync.canSend} onClick={() => void sync.send()}>{busy === 'send' ? 'Sending…' : `Send to ${base}`}</button></>;
  }
  if (!body) return null;
  return (
    <div className="sync-banner" role="status">
      {body}
      {sync.element}
    </div>
  );
}
