import { useEffect, useMemo, useState } from 'react';
import { get, pollJob, post, put } from '../api';
import { useWorkspace } from '../store';
import type { Project } from '../types';
import { Dialog, timeAgo } from './ui';
import { Icon } from '../icons';

interface Repo {
  fullName: string;
  name?: string;
  description: string | null;
  private: boolean;
  defaultBranch: string;
  pushedAt: string | null;
  language: string | null;
}

/** The repository name GitHub would accept, made from a display name */
export const repoSlug = (name: string) =>
  name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);

const REPO_NAME = /^[A-Za-z0-9_.-]{1,100}$/;

/** Shows a job's progress lines while it runs */
function JobProgress({ title, log }: { title: string; log: string[] }) {
  return (
    <div className="job-progress" aria-live="polite">
      <p><strong>{title}</strong></p>
      <pre className="job-log">{log.join('\n') || 'Starting…'}</pre>
    </div>
  );
}

function useJobRunner(onDone: (project: Project & { warnings?: string[] }) => Promise<void>) {
  const [log, setLog] = useState<string[]>([]);
  const [running, setRunning] = useState<string | null>(null);
  const [problem, setProblem] = useState('');
  async function run(title: string, start: () => Promise<{ jobId: string }>) {
    setRunning(title);
    setProblem('');
    setLog([]);
    try {
      const { jobId } = await start();
      const job = await pollJob(jobId, (current) => setLog(current.log ?? []));
      if (job.status !== 'succeeded') throw new Error(job.error ?? 'It stopped without saying why.');
      await onDone(job.result);
    } catch (error) {
      setProblem((error as Error).message);
      setRunning(null);
    }
  }
  return { log, running, problem, setProblem, run };
}

/* ----------------------------------------------------------- name fields */

function NameFields({ name, setName, repo, setRepo, isPrivate, setPrivate, nameLabel = 'Project name', placeholder }: {
  name: string; setName: (value: string) => void; repo: string; setRepo: (value: string) => void;
  isPrivate: boolean; setPrivate: (value: boolean) => void; nameLabel?: string; placeholder?: string;
}) {
  const [touched, setTouched] = useState(false);
  const shown = touched ? repo : repoSlug(name);
  const badRepo = shown !== '' && !REPO_NAME.test(shown);
  useEffect(() => {
    if (!touched) setRepo(repoSlug(name));
  }, [name, touched, setRepo]);
  return (
    <>
      <label className="field"><span>{nameLabel}</span>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder={placeholder} maxLength={80} autoFocus />
      </label>
      <label className="field"><span>GitHub repository</span>
        <input value={shown} placeholder="made from the name" onChange={(e) => { setTouched(true); setRepo(e.target.value.trim()); }} autoCapitalize="off" autoCorrect="off" spellCheck={false} aria-invalid={badRepo} />
        {badRepo && <small className="field-note bad-text">Letters, numbers, dashes, dots and underscores only.</small>}
      </label>
      <label className="check-row">
        <input type="checkbox" checked={isPrivate} onChange={(e) => setPrivate(e.target.checked)} />
        <span>Private repository (only you can see it)</span>
      </label>
    </>
  );
}

/* ------------------------------------------------------------- new tab */

type BackendMode = 'none' | 'create' | 'existing';

function NewProjectForm({ onDone, githubReady }: { onDone: (project: Project & { warnings?: string[] }) => Promise<void>; githubReady: boolean }) {
  const { status, refreshStatus } = useWorkspace();
  const [name, setName] = useState('');
  const [repo, setRepo] = useState('');
  const [isPrivate, setPrivate] = useState(true);
  const [backend, setBackend] = useState<BackendMode>('none');
  const [url, setUrl] = useState('');
  const [key, setKey] = useState('');
  const [token, setToken] = useState('');
  const tokenSaved = Boolean(status?.connections?.supabase?.set);
  const job = useJobRunner(onDone);

  if (job.running) return <JobProgress title={job.running} log={job.log} />;

  const ready = name.trim() && REPO_NAME.test(repo) && githubReady
    && (backend !== 'existing' || (url.trim() && key.trim()))
    && (backend !== 'create' || tokenSaved || /^sbp_[A-Za-z0-9_]{20,}$/.test(token.trim()));

  async function create() {
    await job.run(`Making ${name.trim()}…`, async () => {
      if (backend === 'create' && !tokenSaved) {
        await put('/api/v1/settings/supabase-token', { token: token.trim() });
        await refreshStatus();
      }
      return post('/api/v1/projects/new', {
        name: name.trim(),
        repoName: repo,
        private: isPrivate,
        backend: backend === 'existing' ? { mode: 'existing', url: url.trim(), key: key.trim() } : { mode: backend },
      });
    });
  }

  return (
    <form className="add-form" onSubmit={(event) => { event.preventDefault(); if (ready) void create(); }}>
      <p className="muted small">A new app with a GitHub repository of its own. It starts as Vite, React, TypeScript and Tailwind, laid out like a Lovable project, and nothing else ever writes to it.</p>
      <NameFields name={name} setName={setName} repo={repo} setRepo={setRepo} isPrivate={isPrivate} setPrivate={setPrivate} placeholder="Plant tracker" />

      <fieldset className="choice-group">
        <legend>Backend (database, sign-in, file storage)</legend>
        <label className={`choice${backend === 'none' ? ' on' : ''}`}>
          <input type="radio" name="backend" checked={backend === 'none'} onChange={() => setBackend('none')} />
          <span><strong>None for now</strong><small>Add one any time from Database.</small></span>
        </label>
        <label className={`choice${backend === 'create' ? ' on' : ''}`}>
          <input type="radio" name="backend" checked={backend === 'create'} onChange={() => setBackend('create')} />
          <span><strong>Make a new Supabase project for it</strong><small>In your own Supabase account. The free plan allows 2 active projects.</small></span>
        </label>
        <label className={`choice${backend === 'existing' ? ' on' : ''}`}>
          <input type="radio" name="backend" checked={backend === 'existing'} onChange={() => setBackend('existing')} />
          <span><strong>Use a Supabase project I already have</strong><small>Its address and publishable key go into the app. The secret key never does.</small></span>
        </label>
      </fieldset>

      {backend === 'create' && !tokenSaved && (
        <label className="field"><span>Supabase access token (from supabase.com/dashboard/account/tokens)</span>
          <input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="sbp_…" autoComplete="off" autoCapitalize="off" spellCheck={false} />
          <small className="field-note">Saved encrypted on your server, used only to make and set up Supabase projects.</small>
        </label>
      )}
      {backend === 'existing' && (
        <>
          <label className="field"><span>Project address</span>
            <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://abcdefghijklmnopqrst.supabase.co" autoCapitalize="off" autoCorrect="off" spellCheck={false} inputMode="url" />
          </label>
          <label className="field"><span>Publishable key (Project Settings, API Keys)</span>
            <input value={key} onChange={(e) => setKey(e.target.value)} placeholder="sb_publishable_…" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
          </label>
        </>
      )}

      {!githubReady && <p className="form-error small">Connect GitHub first (More, Connections) so the repository can be made under your account. The token needs permission to create repositories.</p>}
      {job.problem && <div className="form-error" role="alert"><strong>Couldn't make it.</strong> {job.problem}</div>}
      <button type="submit" className="btn primary wide" disabled={!ready}><Icon name="plus" size={16} /> Make the project</button>
    </form>
  );
}

/* --------------------------------------------------------- GitHub tab */

function GitHubForm({ onDone }: { onDone: (project: Project & { warnings?: string[] }) => Promise<void> }) {
  const { status } = useWorkspace();
  const [repos, setRepos] = useState<Repo[] | null>(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [manual, setManual] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const [how, setHow] = useState<'same' | 'copy'>('same');
  const [base, setBase] = useState('');
  const [name, setName] = useState('');
  const [repo, setRepo] = useState('');
  const [isPrivate, setPrivate] = useState(true);
  const connected = status?.connections?.github?.set;
  const job = useJobRunner(onDone);

  useEffect(() => {
    if (!connected) return;
    get('/api/v1/github/repos').then((result) => setRepos(result.repos)).catch((err) => setError((err as Error).message));
  }, [connected]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (repos ?? []).filter((r) => !q || r.fullName.toLowerCase().includes(q) || (r.description ?? '').toLowerCase().includes(q));
  }, [repos, query]);

  function pick(fullName: string) {
    setPicked(fullName);
    const short = fullName.split('/')[1] ?? fullName;
    setName(`${short} (my copy)`);
    setRepo(`${short}-own`);
  }

  if (job.running) return <JobProgress title={job.running} log={job.log} />;

  if (picked) {
    const copyReady = name.trim() && REPO_NAME.test(repo);
    return (
      <form className="add-form" onSubmit={(event) => {
        event.preventDefault();
        if (how === 'same') void job.run(`Importing ${picked}…`, () => post('/api/v1/github/import', { fullName: picked, baseBranch: base.trim() || undefined }));
        else if (copyReady) void job.run(`Copying ${picked} into ${repo}…`, () => post('/api/v1/github/copy', { fullName: picked, name: name.trim(), repoName: repo, private: isPrivate }));
      }}>
        <button type="button" className="btn ghost small back-link" onClick={() => setPicked(null)}>Back to all repositories</button>
        <p className="picked-repo"><Icon name="github" size={16} /> <strong>{picked}</strong></p>
        <fieldset className="choice-group">
          <legend>How do you want to work on it?</legend>
          <label className={`choice${how === 'same' ? ' on' : ''}`}>
            <input type="radio" name="how" checked={how === 'same'} onChange={() => setHow('same')} />
            <span><strong>Work in this repository</strong><small>Your changes and Lovable's meet on main. Get latest brings in Lovable's edits; Send puts yours where Lovable sees them.</small></span>
          </label>
          <label className={`choice${how === 'copy' ? ' on' : ''}`}>
            <input type="radio" name="how" checked={how === 'copy'} onChange={() => setHow('copy')} />
            <span><strong>Copy and continue on my own</strong><small>A new repository with the full history. {picked} is never written to, so Lovable keeps working on it untouched.</small></span>
          </label>
        </fieldset>
        {how === 'same' ? (
          <label className="field"><span>Branch to start from (leave empty for the default)</span>
            <input value={base} onChange={(e) => setBase(e.target.value)} placeholder="main" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
          </label>
        ) : (
          <NameFields name={name} setName={setName} repo={repo} setRepo={setRepo} isPrivate={isPrivate} setPrivate={setPrivate} nameLabel="Name of your copy" />
        )}
        {job.problem && <div className="form-error" role="alert"><strong>{how === 'same' ? "Couldn't import it." : "Couldn't make the copy."}</strong> {job.problem}</div>}
        <button type="submit" className="btn primary wide" disabled={how === 'copy' && !copyReady}>
          {how === 'same' ? <><Icon name="github" size={16} /> Import</> : <><Icon name="copy" size={16} /> Make my copy</>}
        </button>
      </form>
    );
  }

  return (
    <div className="add-form">
      <p className="muted small">Bring in a repository you already have, like one Lovable made. Next you choose: work in it alongside Lovable, or copy it into a new repository of your own.</p>
      {!connected && <p className="form-error small">GitHub isn't connected, so only public repositories can be used. Add a token in More, Connections to see your private ones.</p>}
      {connected && (
        <label className="search wide">
          <Icon name="search" size={15} />
          <input placeholder="Search your repositories" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
      )}
      {error && <p className="form-error small" role="alert">{error}</p>}
      {connected && !repos && !error && <p className="muted">Loading repositories…</p>}
      <ul className="repo-list">
        {filtered.slice(0, 60).map((r) => (
          <li key={r.fullName}>
            <button onClick={() => pick(r.fullName)}>
              <span className="repo-name">{r.fullName}{r.private && <Icon name="lock" size={12} />}</span>
              <span className="muted small">{[r.language, r.defaultBranch, r.pushedAt ? `pushed ${timeAgo(r.pushedAt)}` : null].filter(Boolean).join(', ')}</span>
              {r.description && <span className="repo-desc">{r.description}</span>}
            </button>
          </li>
        ))}
      </ul>
      <form className="inline-form" onSubmit={(event) => { event.preventDefault(); if (/^[\w.-]+\/[\w.-]+$/.test(manual.trim())) pick(manual.trim()); }}>
        <input placeholder="owner/repository" value={manual} onChange={(e) => setManual(e.target.value)} autoCapitalize="off" autoCorrect="off" spellCheck={false} aria-label="Repository as owner/name" />
        <button type="submit" className="btn" disabled={!/^[\w.-]+\/[\w.-]+$/.test(manual.trim())}>Next</button>
      </form>
    </div>
  );
}

/* --------------------------------------------------------- the window */

export function AddProjectDialog({ onClose, initialTab = 'new' }: { onClose: () => void; initialTab?: 'new' | 'github' }) {
  const { status, refreshProjects, selectProject, notify } = useWorkspace();
  const [tab, setTab] = useState<'new' | 'github'>(initialTab);
  const [busy, setBusy] = useState(false);
  const githubReady = Boolean(status?.connections?.github?.set) || status?.gitHost?.local === true;

  async function done(project: Project & { warnings?: string[] }) {
    setBusy(false);
    await refreshProjects();
    selectProject(project.id);
    notify(project.warnings?.length ? `${project.name} is ready. ${project.warnings[0]}` : `${project.name} is ready`, project.warnings?.length ? 'info' : 'success');
    onClose();
  }

  return (
    <Dialog title="Add a project" onClose={busy ? () => undefined : onClose} wide>
      <div className="segmented add-tabs" role="tablist" aria-label="Add a project">
        <button role="tab" aria-selected={tab === 'new'} className={tab === 'new' ? 'on' : ''} onClick={() => setTab('new')}><Icon name="plus" size={14} /> Start new</button>
        <button role="tab" aria-selected={tab === 'github'} className={tab === 'github' ? 'on' : ''} onClick={() => setTab('github')}><Icon name="github" size={14} /> From GitHub</button>
      </div>
      {tab === 'new' ? <NewProjectForm onDone={done} githubReady={githubReady} /> : <GitHubForm onDone={done} />}
    </Dialog>
  );
}

/* --------------------------------------------------- copy and continue */

export function CopyProjectDialog({ project, onClose }: { project: Project; onClose: () => void }) {
  const { refreshProjects, selectProject, notify } = useWorkspace();
  const short = project.repo?.fullName.split('/')[1] ?? project.name;
  const [name, setName] = useState(`${project.name} (my copy)`);
  const [repo, setRepo] = useState(repoSlug(`${short} my copy`));
  const [isPrivate, setPrivate] = useState(true);
  const job = useJobRunner(async (copy) => {
    await refreshProjects();
    selectProject(copy.id);
    notify(`${copy.name} is ready, in its own repository`, 'success');
    onClose();
  });
  const ready = name.trim() && REPO_NAME.test(repo);
  return (
    <Dialog title="Copy and continue" onClose={job.running ? () => undefined : onClose} wide>
      {job.running ? <JobProgress title={job.running} log={job.log} /> : (
        <form className="add-form" onSubmit={(event) => { event.preventDefault(); if (ready) void job.run(`Copying ${project.name}…`, () => post(`/api/v1/projects/${project.id}/copy`, { name: name.trim(), repoName: repo, private: isPrivate })); }}>
          <p className="small">Makes a new GitHub repository with the full history and exactly what you have right now, unsent and unsaved work included. Then you keep going in the copy, on your own.</p>
          <ul className="plain-list small">
            <li><Icon name="check" size={14} /><span>{project.repo ? <><strong>{project.repo.fullName}</strong> is never written to, so Lovable keeps working on it.</> : 'This project is left exactly as it is.'}</span></li>
            <li><Icon name="check" size={14} /><span>Project instructions and model choices come along.</span></li>
            {project.profile?.supabase && <li><Icon name="database" size={14} /><span>The copy still uses the same backend until you move it: Database, then "Use your own Supabase".</span></li>}
          </ul>
          <NameFields name={name} setName={setName} repo={repo} setRepo={setRepo} isPrivate={isPrivate} setPrivate={setPrivate} nameLabel="Name of your copy" />
          {job.problem && <div className="form-error" role="alert"><strong>Couldn't make the copy.</strong> {job.problem}</div>}
          <button type="submit" className="btn primary wide" disabled={!ready}><Icon name="copy" size={16} /> Make my copy</button>
        </form>
      )}
    </Dialog>
  );
}

/* ------------------------------------------ use your own Supabase in code */

interface BackendPlan { independent: boolean; current: { url: string | null; key: string | null }; phrase: string; warnings: string[] }

export function OwnBackendCard({ project }: { project: Project }) {
  const { notify, refreshProjects } = useWorkspace();
  const [plan, setPlan] = useState<BackendPlan | null>(null);
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState('');
  const [key, setKey] = useState('');
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [copying, setCopying] = useState(false);

  useEffect(() => {
    get(`/api/v1/projects/${project.id}/backend`).then(setPlan).catch(() => setPlan(null));
  }, [project.id, project.ownBackend?.url]);

  if (!plan) return null;
  const norm = (text: string) => text.toLowerCase().replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim();
  const matches = norm(typed) === plan.phrase;

  async function apply() {
    setBusy(true);
    setProblem('');
    try {
      const result = await post(`/api/v1/projects/${project.id}/backend`, { url: url.trim(), key: key.trim(), confirm: typed });
      notify(result.changed.length ? `Switched ${result.changed.length} file${result.changed.length === 1 ? '' : 's'} to your Supabase. Send to put it on GitHub.` : 'The code already uses that Supabase project.', 'success');
      setOpen(false);
      setTyped('');
      await refreshProjects();
      setPlan(await get(`/api/v1/projects/${project.id}/backend`));
    } catch (error) {
      setProblem((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="setting-card own-backend">
      <div className="setting-head"><h3>Use your own Supabase in the code</h3></div>
      <p className="small">
        The app's code talks to <strong>{plan.current.url ?? 'no Supabase project yet'}</strong>
        {project.ownBackend?.url && project.ownBackend.url === plan.current.url ? ', which is yours.' : '.'}
      </p>
      {!plan.independent && (
        <p className="small note-warn">This repository is shared with Lovable. Switching its code means the app Lovable builds stops using Lovable's backend. To keep Lovable working, make an independent copy first.</p>
      )}
      {plan.warnings.length > 0 && (
        <ul className="plain-list small warn-list">
          {plan.warnings.map((warning) => <li key={warning}><Icon name="alert" size={14} /><span>{warning}</span></li>)}
        </ul>
      )}
      {!open ? (
        <div className="row-actions">
          <button className="btn" onClick={() => setOpen(true)}><Icon name="database" size={16} /> Switch to my Supabase</button>
          {!plan.independent && <button className="btn ghost" onClick={() => setCopying(true)}><Icon name="copy" size={16} /> Copy and continue</button>}
        </div>
      ) : (
        <form className="add-form" onSubmit={(event) => { event.preventDefault(); if (matches && url.trim() && key.trim() && !busy) void apply(); }}>
          <p className="muted small">Move the data first (FAILSAFE above), then switch the code. .env, the Supabase client and any file with the old address written into it (stored image links, for example) are changed in one commit you can undo from History.</p>
          <label className="field"><span>Your project's address</span>
            <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://abcdefghijklmnopqrst.supabase.co" autoCapitalize="off" autoCorrect="off" spellCheck={false} inputMode="url" />
          </label>
          <label className="field"><span>Publishable key</span>
            <input value={key} onChange={(e) => setKey(e.target.value)} placeholder="sb_publishable_…" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
          </label>
          <label className="field"><span>Type <code className="phrase">{plan.phrase}</code> to confirm</span>
            <input value={typed} onChange={(e) => setTyped(e.target.value)} autoCapitalize="off" autoCorrect="off" spellCheck={false} />
          </label>
          {problem && <div className="form-error" role="alert"><strong>Couldn't switch.</strong> {problem}</div>}
          <div className="row-actions">
            <button type="button" className="btn ghost" onClick={() => { setOpen(false); setProblem(''); }}>Cancel</button>
            <button type="submit" className={`btn ${plan.independent ? 'primary' : 'danger'}`} disabled={!matches || !url.trim() || !key.trim() || busy}>{busy ? 'Switching…' : 'Switch the code'}</button>
          </div>
        </form>
      )}
      {copying && <CopyProjectDialog project={project} onClose={() => setCopying(false)} />}
    </section>
  );
}
