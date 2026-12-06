import { LookCard, SplashCard } from './Look';
import { useEffect, useState } from 'react';
import { del, get, patch, post, put } from '../api';
import { useWorkspace } from '../store';
import { Dialog, timeAgo } from './ui';
import { Icon } from '../icons';
import { AutoSettingsCard } from './Models';
import { ProjectInstructionsCard, SkillsCard, WorkspaceInstructionsCard } from './Knowledge';
import { UpdatesCard } from './Updates';
import { MusicSettings } from './Music';

type Tab = 'agents' | 'knowledge' | 'connections' | 'project' | 'updates' | 'security' | 'music';

export function SettingsDialog({ onClose, onSignedOut }: { onClose: () => void; onSignedOut: () => void }) {
  const [tab, setTab] = useState<Tab>('agents');
  return (
    <Dialog title="Settings" onClose={onClose} wide>
      <div className="segmented" role="tablist">
        {(['agents', 'knowledge', 'connections', 'project', 'updates', 'music', 'security'] as Tab[]).map((item) => (
          <button key={item} role="tab" aria-selected={tab === item} className={tab === item ? 'on' : ''} onClick={() => setTab(item)}>
            {{ agents: 'Agents', knowledge: 'Instructions', connections: 'Connections', project: 'This project', updates: 'Updates', music: 'Look and music', security: 'Security' }[item]}
          </button>
        ))}
      </div>
      <div className="settings-body">
        {tab === 'agents' && <Agents />}
        {tab === 'knowledge' && <KnowledgeSettings />}
        {tab === 'connections' && <Connections />}
        {tab === 'project' && <ProjectSettings />}
        {tab === 'updates' && <div className="settings-list"><UpdatesCard /></div>}
        {tab === 'music' && <><LookCard /><MusicSettings /><SplashCard /></>}
        {tab === 'security' && <Security onSignedOut={onSignedOut} />}
      </div>
    </Dialog>
  );
}

export function Agents() {
  const { status, refreshStatus, models, refreshModels, notify } = useWorkspace();
  const [signIn, setSignIn] = useState<Record<string, any>>({});
  const [code, setCode] = useState('');
  const agents = status?.agents ?? {};
  const cli = status?.cli ?? {};

  async function start(agent: 'claude' | 'codex') {
    try {
      const session = await post(`/api/v1/agents/${agent}/sign-in`);
      setSignIn((all) => ({ ...all, [agent]: session }));
      const poll = setInterval(async () => {
        const current = await get(`/api/v1/agents/${agent}/sign-in`).catch(() => null);
        setSignIn((all) => ({ ...all, [agent]: current }));
        if (!current || ['succeeded', 'failed', 'cancelled', 'completed'].includes(current.state ?? current.status)) {
          clearInterval(poll);
          await refreshStatus();
          await refreshModels(true);
        }
      }, 2500);
    } catch (error) {
      notify((error as Error).message, 'error');
    }
  }

  return (
    <div className="settings-list">
      <AutoSettingsCard />
      <ReplyStyleCard />
      <p className="muted small">Agents sign in on the dev machine with their own official login. Your subscription is used; no API keys are stored here.</p>
      {(['claude', 'codex'] as const).map((agent) => {
        const auth = agents[agent] ?? {};
        const session = signIn[agent];
        const detected = models[agent];
        return (
          <section key={agent} className="setting-card">
            <div className="setting-head">
              <strong>{agent === 'claude' ? 'Claude Code' : 'Codex'}</strong>
              <span className={`pill ${auth.signedIn ? 'ok' : 'bad'}`}>{auth.signedIn ? `Signed in${auth.detail ? `: ${auth.detail}` : ''}` : 'Signed out'}</span>
              {!auth.signedIn && auth.error && <span className="small bad agent-reason">{auth.error}</span>}
            </div>
            <p className="muted small">{cli[agent]?.installed ? `Installed: ${cli[agent].version}` : `Not installed on the dev machine. Install with npm install -g ${agent === 'claude' ? '@anthropic-ai/claude-code' : '@openai/codex'}.`}</p>
            <p className="muted small">
              Models: {detected?.models?.length ? detected.models.map((m) => m.name).join(', ') : detected?.error ?? 'not read yet'}
              {detected?.source ? ` (from ${detected.source})` : ''}
            </p>
            {session?.url && (
              <div className="sign-in-flow">
                <p className="small">Open this page, sign in, then paste the code it shows.</p>
                <a className="btn" href={session.url} target="_blank" rel="noreferrer"><Icon name="external" size={14} /> Open sign-in page</a>
                {session.userCode && <p className="small">Code to enter: <code>{session.userCode}</code></p>}
                <div className="inline-form">
                  <input placeholder="Paste the code from the sign-in page" value={code} onChange={(e) => setCode(e.target.value)} autoCapitalize="off" />
                  <button className="btn primary" disabled={!code.trim()} onClick={async () => { try { await patch(`/api/v1/agents/${agent}/sign-in`, { code: code.trim() }); setCode(''); } catch (error) { notify((error as Error).message, 'error'); } }}>Submit code</button>
                </div>
              </div>
            )}
            {session?.message && <p className="muted small">{session.message}</p>}
            <div className="row-actions">
              <button className="btn" onClick={() => void start(agent)}>{auth.signedIn ? 'Sign in again' : 'Sign in'}</button>
              {session && <button className="btn ghost" onClick={async () => { await del(`/api/v1/agents/${agent}/sign-in`).catch(() => undefined); setSignIn((all) => ({ ...all, [agent]: null })); }}>Cancel</button>}
            </div>
          </section>
        );
      })}
      <button className="btn ghost small" onClick={() => void refreshModels(true)}><Icon name="refresh" size={14} /> Detect models again</button>
    </div>
  );
}

export function ReplyStyleCard() {
  const { notify } = useWorkspace();
  const [style, setStyle] = useState<'friendly' | 'detailed' | null>(null);
  useEffect(() => {
    get('/api/v1/settings/reply-style').then((result) => setStyle(result.style)).catch(() => setStyle('friendly'));
  }, []);
  async function choose(next: 'friendly' | 'detailed') {
    const before = style;
    setStyle(next);
    try {
      await put('/api/v1/settings/reply-style', { style: next });
      notify(next === 'friendly' ? 'Replies will lead with a plain summary' : 'Replies will include the full technical detail', 'success');
    } catch (error) {
      setStyle(before);
      notify((error as Error).message, 'error');
    }
  }
  return (
    <section className="setting-card">
      <div className="setting-head">
        <strong>How replies read</strong>
      </div>
      <div className="segmented small" role="radiogroup" aria-label="Reply style">
        <button role="radio" aria-checked={style === 'friendly'} className={style === 'friendly' ? 'on' : ''} disabled={!style} onClick={() => void choose('friendly')}>💬 Plain English</button>
        <button role="radio" aria-checked={style === 'detailed'} className={style === 'detailed' ? 'on' : ''} disabled={!style} onClick={() => void choose('detailed')}>🧰 Full detail</button>
      </div>
      <p className="muted small">
        {style === 'detailed'
          ? 'The agents explain everything: files, commands and the technical reasoning. Applies to the next run.'
          : 'The agents lead with a short summary of what changed, skip the routine technical detail, and offer more when there is more worth knowing. Applies to the next run.'}
      </p>
    </section>
  );
}

export function Connections() {
  const { status, refreshStatus, notify } = useWorkspace();
  const [github, setGithub] = useState('');
  const [vercel, setVercel] = useState('');
  const [team, setTeam] = useState('');
  const connections = status?.connections ?? {};
  const save = async (path: string, body: unknown, done: () => void) => {
    try {
      const result = await put(path, body);
      done();
      await refreshStatus();
      notify(result.connected ? `Connected${result.login ? ` as ${result.login}` : ''}` : 'Disconnected', 'success');
    } catch (error) {
      notify((error as Error).message, 'error');
    }
  };
  return (
    <div className="settings-list">
      <section className="setting-card">
        <div className="setting-head"><strong>GitHub</strong><span className={`pill ${connections.github?.set ? 'ok' : 'bad'}`}>{connections.github?.set ? `Connected ${timeAgo(connections.github.updatedAt)}` : 'Not connected'}</span></div>
        <p className="muted small">Use a fine-grained personal access token limited to the repositories you want here, with Contents and Pull requests set to read and write. It is stored encrypted on the dev machine and never sent to this browser again.</p>
        <div className="inline-form">
          <input type="password" placeholder="github_pat_…" value={github} onChange={(e) => setGithub(e.target.value)} autoComplete="off" />
          <button className="btn primary" disabled={!github} onClick={() => void save('/api/v1/settings/connections/github', { token: github }, () => setGithub(''))}>Save</button>
          {connections.github?.set && <button className="btn ghost" onClick={() => void save('/api/v1/settings/connections/github', { token: null }, () => undefined)}>Disconnect</button>}
        </div>
      </section>
      <section className="setting-card">
        <div className="setting-head"><strong>Vercel</strong><span className={`pill ${connections.vercel?.set ? 'ok' : 'bad'}`}>{connections.vercel?.set ? 'Connected' : 'Not connected'}</span></div>
        <p className="muted small">A Vercel token scoped to the team that owns your projects. Preview deploys need a pushed branch; production deploys need typed approval.</p>
        <div className="inline-form">
          <input type="password" placeholder="Vercel token" value={vercel} onChange={(e) => setVercel(e.target.value)} autoComplete="off" />
          <input placeholder="Team id (optional)" value={team} onChange={(e) => setTeam(e.target.value)} autoCapitalize="off" />
          <button className="btn primary" disabled={!vercel} onClick={() => void save('/api/v1/settings/connections/vercel', { token: vercel, teamId: team || undefined }, () => setVercel(''))}>Save</button>
          {connections.vercel?.set && <button className="btn ghost" onClick={() => void save('/api/v1/settings/connections/vercel', { token: null }, () => undefined)}>Disconnect</button>}
        </div>
      </section>
      <section className="setting-card">
        <div className="setting-head"><strong>Cloudflare (Image Studio)</strong><span className={`pill ${connections.cloudflare?.set ? 'ok' : 'bad'}`}>{connections.cloudflare?.set ? `Connected, account ${connections.cloudflare.account}` : 'Not connected'}</span></div>
        <p className="muted small">Free image generation with your own Cloudflare account's daily allowance. Connect it from the Image Studio, which walks you through the three steps.</p>
        {connections.cloudflare?.set && (
          <div className="row-actions"><button className="btn ghost" onClick={() => void save('/api/v1/settings/connections/cloudflare', { token: null }, () => undefined)}>Disconnect</button></div>
        )}
      </section>
      <section className="setting-card">
        <div className="setting-head"><strong>SHPBL governance</strong><span className="pill">{status?.governance?.enabled ? 'On' : 'Off'}</span></div>
        <p className="muted small">{status?.governance?.status}</p>
      </section>
    </div>
  );
}

/** Instructions and skills: what the agent knows before it reads the code */
export function KnowledgeSettings() {
  const { project } = useWorkspace();
  return (
    <div className="settings-list">
      {project && <ProjectInstructionsCard />}
      <WorkspaceInstructionsCard />
      <SkillsCard />
    </div>
  );
}

export function ProjectSettings() {
  const { project, projectId, refreshProject, notify } = useWorkspace();
  if (!project) return <p className="muted">Open a project first.</p>;
  return (
    <div className="settings-list">
      <ProjectInstructionsCard />
      <section className="setting-card">
        <div className="setting-head"><strong>Automatic repair after a build</strong></div>
        <p className="muted small">After each build the type check runs. If it finds errors, the agent can try to fix them on its own, up to this many times.</p>
        <div className="segmented small">
          {[0, 1, 2].map((value) => (
            <button key={value} className={project.settings.autoRepair === value ? 'on' : ''} onClick={async () => { try { await patch(`/api/v1/projects/${projectId}`, { autoRepair: value }); await refreshProject(); } catch (error) { notify((error as Error).message, 'error'); } }}>
              {value === 0 ? 'Off' : `${value} attempt${value === 1 ? '' : 's'}`}
            </button>
          ))}
        </div>
      </section>
      {project.profile && (
        <section className="setting-card">
          <div className="setting-head"><strong>Detected setup</strong></div>
          <dl className="kv">
            <dt>Frameworks</dt><dd>{project.profile.frameworks.join(', ') || project.profile.framework}</dd>
            <dt>Package manager</dt><dd>{project.profile.packageManager}</dd>
            <dt>Preview script</dt><dd>{project.profile.previewScript ?? 'none'}</dd>
            <dt>Scripts</dt><dd>{Object.keys(project.profile.scripts).join(', ') || 'none'}</dd>
          </dl>
          {project.profile.notes.map((note) => <p key={note} className="muted small">{note}</p>)}
          <button className="btn small" onClick={async () => { await post(`/api/v1/projects/${projectId}/profile`); await refreshProject(); }}>Read the repository again</button>
        </section>
      )}
    </div>
  );
}

export function Security({ onSignedOut }: { onSignedOut: () => void }) {
  const [sessions, setSessions] = useState<any[]>([]);
  const [audit, setAudit] = useState<any>(null);
  const { projectId } = useWorkspace();
  useEffect(() => {
    get('/api/v1/settings/sessions').then(setSessions).catch(() => undefined);
    get(`/api/v1/audit?limit=40${projectId ? `&projectId=${projectId}` : ''}`).then(setAudit).catch(() => undefined);
  }, [projectId]);
  return (
    <div className="settings-list">
      <section className="setting-card">
        <div className="setting-head"><strong>Signed-in devices</strong></div>
        <ul className="session-list">
          {sessions.map((session) => <li key={session.id}>{session.current ? 'This device' : session.userAgent.split(') ')[0].replace('Mozilla/5.0 (', '')}<span className="muted small"> last seen {timeAgo(session.lastSeen)}</span></li>)}
        </ul>
        <div className="row-actions">
          <button className="btn" onClick={async () => { await post('/api/v1/auth/logout'); onSignedOut(); }}><Icon name="logout" size={14} /> Sign out</button>
          <button className="btn danger-outline" onClick={async () => { if (window.confirm('Sign out every device, including this one?')) { await post('/api/v1/settings/sessions/revoke-all'); onSignedOut(); } }}>Sign out everywhere</button>
        </div>
      </section>
      {audit && (
        <section className="setting-card">
          <div className="setting-head"><strong>Audit log</strong><span className={`pill ${audit.chain.ok ? 'ok' : 'bad'}`}>{audit.chain.ok ? `Chain intact, ${audit.chain.entries} entries` : `Chain broken at ${audit.chain.brokenAt}`}</span></div>
          <ul className="audit-list">
            {audit.entries.map((entry: any) => (
              <li key={entry.seq} className={entry.outcome}>
                <code>{entry.action}</code> <span className="muted small">{entry.outcome}, {timeAgo(entry.at)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
