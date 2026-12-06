// Phone screens around the existing panels: Build (checks at a glance), More (everything else),
// Projects, and the header every sub-screen shares.
import { useMemo, useState, type ReactNode } from 'react';
import { MusicSettings } from './Music';
import { useMusic } from '../music';
import { setSplashEnabled, splashEnabled } from './Splash';
import { useWorkspace } from '../store';
import { Icon, type IconName } from '../icons';
import { Mascot, moodFor } from './Brand';
import { Checks } from './Checks';
import { ProjectList, ProjectThumb } from './Sidebar';
import { Agents, Connections, KnowledgeSettings, ProjectSettings, Security } from './SettingsDialog';
import { UpdatesCard } from './Updates';
import type { MobileScreen } from './Shell';

export function ScreenHeader({ title, onBack, right }: { title: string; onBack?: () => void; right?: ReactNode }) {
  return (
    <header className="screen-head">
      {onBack && <button className="icon-btn" onClick={onBack} aria-label="Back"><Icon name="chevron" size={22} style={{ transform: 'rotate(180deg)' }} /></button>}
      <h1 className="screen-title">{title}</h1>
      <span className="bar-spacer" />
      {right}
    </header>
  );
}

export function BuildScreen({ go }: { go: (screen: MobileScreen) => void }) {
  const { project, diagnostics, runs, run, previewErrors, git } = useWorkspace();
  const last = useMemo(() => [...runs].sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0] ?? null, [runs]);
  const mood = moodFor(run, last);
  const errors = diagnostics && !diagnostics.running ? diagnostics.errorCount ?? 0 : null;
  const changes = git ? git.ahead + git.uncommitted.length : 0;
  const state = run ? 'running' : diagnostics?.running ? 'checking' : errors === null ? 'unknown' : errors === 0 && previewErrors.length === 0 ? 'ok' : 'bad';
  const headline = { running: 'Building', checking: 'Checking', unknown: 'Not checked yet', ok: 'All checks passed', bad: errors ? `${errors} error${errors === 1 ? '' : 's'} to fix` : 'The preview reported errors' }[state];
  if (!project) return null;
  return (
    <div className="screen build-screen">
      <ScreenHeader title="Build" />
      <div className="screen-scroll">
        <section className={`build-hero ${state}`}>
          {state === 'ok' ? <span className="ring ok"><Icon name="check" size={38} /></span>
            : state === 'bad' ? <span className="ring bad"><Icon name="alert" size={34} /></span>
            : <Mascot mood={mood} size="sm" />}
          <h2>{headline}</h2>
          <p className="muted small">{last ? `Last run: ${last.prompt.slice(0, 90)}${last.prompt.length > 90 ? '…' : ''}` : 'No runs yet in this project.'}</p>
        </section>
        <dl className="stat-row">
          <div><dt>Type errors</dt><dd>{errors === null ? '–' : errors}</dd></div>
          <div><dt>Preview errors</dt><dd>{previewErrors.length}</dd></div>
          <div><dt>Changes</dt><dd>{changes}</dd></div>
        </dl>
        <div className="stack-actions">
          <button className="btn primary wide" onClick={() => go('preview')}><Icon name="preview" size={16} /> Open preview</button>
          <button className="btn wide" onClick={() => go('ship')}><Icon name="rocket" size={16} /> Ship and deploy</button>
          <button className="btn wide ghost" onClick={() => go('logs')}><Icon name="terminal" size={16} /> View logs</button>
        </div>
        <div className="build-checks"><Checks /></div>
      </div>
    </div>
  );
}

type MenuItem = { id: MobileScreen; label: string; hint: string; icon: IconName; tint: string; needsProject?: boolean };

const WORKSPACE: MenuItem[] = [
  { id: 'code', label: 'Code', hint: 'Files and the editor', icon: 'code', tint: 'cyan', needsProject: true },
  { id: 'preview', label: 'Preview', hint: 'The running app', icon: 'preview', tint: 'azure', needsProject: true },
  { id: 'changes', label: 'Changes', hint: 'What the agents changed', icon: 'branch', tint: 'violet', needsProject: true },
  { id: 'history', label: 'History', hint: 'Checkpoints and restore', icon: 'history', tint: 'magenta', needsProject: true },
  { id: 'logs', label: 'Logs', hint: 'Dev server and jobs', icon: 'terminal', tint: 'slate', needsProject: true },
];
const CREATE: MenuItem[] = [
  { id: 'studio', label: 'Image Studio', hint: 'Make images free with AI and save them into the app', icon: 'image', tint: 'magenta', needsProject: true },
];
const SHIP: MenuItem[] = [
  { id: 'ship', label: 'Ship and deploy', hint: 'Get latest, send to GitHub, Vercel', icon: 'rocket', tint: 'ember', needsProject: true },
  { id: 'database', label: 'Database and FAILSAFE', hint: 'Move and back up the backend', icon: 'database', tint: 'ok', needsProject: true },
];

export function MoreScreen({ go }: { go: (screen: MobileScreen) => void }) {
  const { project, git, previewErrors, status, update } = useWorkspace();
  const agents = status?.agents ?? {};
  const connections = status?.connections ?? {};
  const signedIn = (['claude', 'codex'] as const).filter((agent) => agents[agent]?.signedIn).map((agent) => (agent === 'claude' ? 'Claude' : 'Codex'));
  const music = useMusic();
  const musicHint = music.tracks.length ? `${music.tracks.length} ${music.tracks.length === 1 ? 'song' : 'songs'}${music.playing ? `, playing ${music.current?.title}` : ''}` : 'Add your songs, intro screen';
  const setup: MenuItem[] = [
    { id: 'agents', label: 'Agents and models', hint: signedIn.length ? `${signedIn.join(' and ')} signed in, Auto picks models` : 'No agent signed in yet', icon: 'sparkle', tint: 'violet' },
    { id: 'knowledge', label: 'Instructions and skills', hint: 'Rules the agent follows, skills from Lovable', icon: 'book', tint: 'magenta' },
    { id: 'connections', label: 'Connections', hint: `GitHub ${connections.github?.set ? '✓' : '✕'}, Vercel ${connections.vercel?.set ? '✓' : '✕'}, Cloudflare ${connections.cloudflare?.set ? '✓' : '✕'}`, icon: 'github', tint: 'azure' },
    { id: 'projectsettings', label: 'This project', hint: 'Auto repair and detected setup', icon: 'tune', tint: 'cyan', needsProject: true },
    { id: 'updates', label: 'Updates', hint: update?.latest?.behind ? `${update.latest.behind} new ${update.latest.behind === 1 ? 'change' : 'changes'} ready` : 'Command Handler is up to date', icon: 'download', tint: 'cyan' },
    { id: 'security', label: 'Security', hint: 'Devices, sign out, audit log', icon: 'lock', tint: 'slate' },
  ];
  const fun: MenuItem[] = [
    { id: 'music', label: 'Music and intro', hint: musicHint, icon: 'music', tint: 'magenta' },
  ];
  const badge = (id: MobileScreen) => {
    if (id === 'changes' && git && git.ahead + git.uncommitted.length > 0) return { value: git.ahead + git.uncommitted.length, bad: false };
    if (id === 'logs' && previewErrors.length) return { value: previewErrors.length, bad: true };
    if (id === 'agents' && signedIn.length === 0) return { value: '!', bad: true };
    if (id === 'updates' && update?.latest?.behind) return { value: update.latest.behind, bad: false };
    return null;
  };
  const menu = (title: string, items: MenuItem[]) => (
    <section className="menu-group">
      <h2 className="menu-title">{title}</h2>
      <ul className="menu">
        {items.map((item) => {
          const mark = badge(item.id);
          return (
            <li key={item.id}>
              <button onClick={() => go(item.id)} disabled={item.needsProject && !project}>
                <span className={`menu-icon tint-${item.tint}`}><Icon name={item.icon} size={19} /></span>
                <span className="menu-main"><span>{item.label}</span><span className="menu-hint">{item.hint}</span></span>
                {mark ? <span className={`badge${mark.bad ? ' bad' : ''}`}>{mark.value}</span> : null}
                <Icon name="chevron" size={16} className="menu-chev" />
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
  return (
    <div className="screen more-screen">
      <ScreenHeader title="More" />
      <div className="screen-scroll">
        {project && (
          <div className="profile-card">
            <ProjectThumb name={project.name} size={48} />
            <div className="plate-main">
              <span className="plate-title">{project.name}</span>
              <span className="plate-meta">{project.repo?.fullName ?? 'Local project'}</span>
            </div>
            <span className={`status-chip ${status?.engine?.ok ? 'ok' : 'bad'}`}>{status?.engine?.ok ? '● Online' : '● Offline'}</span>
          </div>
        )}
        {menu('Create', CREATE)}
        {menu('Workspace', WORKSPACE)}
        {menu('Ship', SHIP)}
        {menu('Setup', setup)}
        {menu('Fun', fun)}
      </div>
    </div>
  );
}

const SETUP_TITLES: Record<string, string> = { music: 'Music', agents: 'Agents and models', knowledge: 'Instructions and skills', connections: 'Connections', projectsettings: 'This project', updates: 'Updates', security: 'Security' };

export function SetupScreen({ id, onBack, onSignedOut }: { id: MobileScreen; onBack: () => void; onSignedOut: () => void }) {
  return (
    <div className="screen setup-screen">
      <ScreenHeader title={SETUP_TITLES[id] ?? 'Settings'} onBack={onBack} />
      <div className="screen-scroll">
        <div className="setup-body">
          {id === 'music' && <><MusicSettings /><SplashCard /></>}
          {id === 'agents' && <Agents />}
          {id === 'knowledge' && <KnowledgeSettings />}
          {id === 'connections' && <Connections />}
          {id === 'updates' && <div className="settings-list"><UpdatesCard /></div>}
          {id === 'projectsettings' && <ProjectSettings />}
          {id === 'security' && <Security onSignedOut={onSignedOut} />}
        </div>
      </div>
    </div>
  );
}

export const isSetupScreen = (id: string) => id in SETUP_TITLES;

export function ProjectsScreen({ openImport, onOpened }: { openImport: () => void; onOpened: () => void }) {
  return (
    <div className="screen projects-screen">
      <ScreenHeader title="Projects" right={<button className="add-btn" onClick={openImport} aria-label="Import from GitHub"><Icon name="plus" size={20} /></button>} />
      <div className="screen-scroll">
        <ProjectList onOpened={onOpened} />
        <div className="pad"><button className="btn wide" onClick={openImport}><Icon name="github" size={16} /> Import from GitHub</button></div>
      </div>
    </div>
  );
}

function SplashCard() {
  const [on, setOn] = useState(splashEnabled);
  return (
    <div className="settings-list">
      <section className="setting-card">
        <div className="setting-head"><h3>Opening screen</h3></div>
        <p className="small muted">The 8 second KESJr intro that plays when you open the app. Tap it any time to skip.</p>
        <label className="check-row">
          <input type="checkbox" checked={on} onChange={(event) => { setSplashEnabled(event.target.checked); setOn(event.target.checked); }} />
          <span>Play the intro when the app opens</span>
        </label>
      </section>
    </div>
  );
}
