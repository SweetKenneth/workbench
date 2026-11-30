import { useMemo, useState } from 'react';
import { useWorkspace } from '../store';
import { Icon } from '../icons';
import { Wordmark } from './Brand';
import { timeAgo } from './ui';
import { FileTree } from './FileTree';
import { History } from './History';

export function ProjectList({ onOpened, compact }: { onOpened?: () => void; compact?: boolean }) {
  const { projects, projectId, selectProject } = useWorkspace();
  const [query, setQuery] = useState('');
  const sorted = useMemo(() => {
    const q = query.trim().toLowerCase();
    return projects
      .filter((p) => !q || p.name.toLowerCase().includes(q) || (p.repo?.fullName ?? '').toLowerCase().includes(q))
      .sort((a, b) => (b.lastActiveAt ?? '').localeCompare(a.lastActiveAt ?? ''));
  }, [projects, query]);
  return (
    <div className="project-list">
      {projects.length > 6 && (
        <label className="search">
          <Icon name="search" size={15} />
          <input placeholder="Find a project" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Find a project" />
        </label>
      )}
      <ul>
        {sorted.map((project) => (
          <li key={project.id}>
            <button
              className={`project-row${project.id === projectId ? ' on' : ''}`}
              onClick={() => {
                selectProject(project.id);
                onOpened?.();
              }}
            >
              <span className="project-name">{project.name}</span>
              <span className="project-meta">
                {project.repo ? project.repo.fullName : 'Local project'}
                {!compact && project.lastActiveAt ? `, ${timeAgo(project.lastActiveAt)}` : ''}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {projects.length === 0 && <p className="muted small pad">No projects yet. Import one of your GitHub repositories to start.</p>}
    </div>
  );
}

export function Sidebar({ openImport, openSettings, onOpenFile, onOpenHistory }: { openImport: () => void; openSettings: () => void; onOpenFile: () => void; onOpenHistory: () => void }) {
  const { project, status } = useWorkspace();
  const [section, setSection] = useState<'files' | 'history'>('files');
  const engineOk = status?.engine?.ok;
  return (
    <div className="sidebar">
      <header className="sidebar-head">
        <Wordmark size="sm" />
        <span className={`engine-dot ${engineOk ? 'ok' : 'down'}`} title={engineOk ? 'Engine connected' : status?.engine?.error ?? 'Engine offline'} />
      </header>
      <div className="sidebar-section">
        <div className="section-head">
          <h3>Projects</h3>
          <button className="icon-btn small" onClick={openImport} title="Import from GitHub" aria-label="Import from GitHub"><Icon name="plus" size={16} /></button>
        </div>
        <ProjectList />
      </div>
      {project && (
        <div className="sidebar-section grow">
          <div className="section-head">
            <div className="mini-tabs" role="tablist">
              <button role="tab" aria-selected={section === 'files'} className={section === 'files' ? 'on' : ''} onClick={() => setSection('files')}>Files</button>
              <button role="tab" aria-selected={section === 'history'} className={section === 'history' ? 'on' : ''} onClick={() => setSection('history')}>History</button>
            </div>
          </div>
          <div className="section-scroll">
            {section === 'files' ? <FileTree onOpen={onOpenFile} /> : <History compact onOpenDiff={onOpenHistory} />}
          </div>
        </div>
      )}
      <footer className="sidebar-foot">
        <button className="ghost-row" onClick={openSettings}><Icon name="settings" size={16} /> Settings and connections</button>
      </footer>
    </div>
  );
}
