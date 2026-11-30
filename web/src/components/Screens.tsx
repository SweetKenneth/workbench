// Phone screens around the existing panels: Build (checks at a glance), More (everything else),
// Projects, and the header every sub-screen shares.
import { useMemo, type ReactNode } from 'react';
import { useWorkspace } from '../store';
import { Icon, type IconName } from '../icons';
import { Mascot, moodFor } from './Brand';
import { Checks } from './Checks';
import { ProjectList } from './Sidebar';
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

const MORE: Array<{ id: MobileScreen; label: string; hint: string; icon: IconName }> = [
  { id: 'code', label: 'Code', hint: 'Files and the editor', icon: 'code' },
  { id: 'preview', label: 'Preview', hint: 'The running app', icon: 'preview' },
  { id: 'changes', label: 'Changes', hint: 'What the agents changed', icon: 'branch' },
  { id: 'checks', label: 'Checks', hint: 'Type check results', icon: 'check' },
  { id: 'logs', label: 'Logs', hint: 'Dev server and jobs', icon: 'terminal' },
  { id: 'history', label: 'History', hint: 'Checkpoints and restore', icon: 'history' },
  { id: 'ship', label: 'Ship and deploy', hint: 'Branch, push, pull request, Vercel', icon: 'rocket' },
  { id: 'database', label: 'Database and FAILSAFE', hint: 'Move and back up the backend', icon: 'database' },
];

export function MoreScreen({ go, openSettings }: { go: (screen: MobileScreen) => void; openSettings: () => void }) {
  const { project, git, diagnostics, previewErrors, status } = useWorkspace();
  const badge = (id: MobileScreen) => {
    if (id === 'changes' && git && git.ahead + git.uncommitted.length > 0) return git.ahead + git.uncommitted.length;
    if (id === 'checks' && diagnostics?.ok === false) return diagnostics.errorCount;
    if (id === 'logs' && previewErrors.length) return previewErrors.length;
    return null;
  };
  return (
    <div className="screen more-screen">
      <ScreenHeader title="More" />
      <div className="screen-scroll">
        <ul className="menu">
          {MORE.map((item) => (
            <li key={item.id}>
              <button onClick={() => go(item.id)} disabled={!project}>
                <span className="menu-icon"><Icon name={item.icon} size={19} /></span>
                <span className="menu-main"><span>{item.label}</span><span className="menu-hint">{item.hint}</span></span>
                {badge(item.id) ? <span className={`badge${item.id === 'changes' ? '' : ' bad'}`}>{badge(item.id)}</span> : null}
                <Icon name="chevron" size={16} className="menu-chev" />
              </button>
            </li>
          ))}
          <li>
            <button onClick={openSettings}>
              <span className="menu-icon"><Icon name="settings" size={19} /></span>
              <span className="menu-main"><span>Settings</span><span className="menu-hint">Agents, connections, security</span></span>
              <Icon name="chevron" size={16} className="menu-chev" />
            </button>
          </li>
        </ul>
        <p className="muted small engine-line"><span className={`engine-dot ${status?.engine?.ok ? 'ok' : 'down'}`} /> {status?.engine?.ok ? 'Engine connected' : 'Engine offline'}</p>
      </div>
    </div>
  );
}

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
