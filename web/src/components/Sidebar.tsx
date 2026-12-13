import { useMemo, useState } from 'react';
import { useTheme } from '../theme';
import { useWorkspace } from '../store';
import { Icon } from '../icons';
import { Wordmark } from './Brand';
import { Dialog, timeAgo, useApproval } from './ui';
import { post } from '../api';
import type { Project } from '../types';
import { FileTree } from './FileTree';
import { History } from './History';
import { CopyProjectDialog } from './AddProject';

const THUMBS = [
  ['#22c7f5', '#4c6bff', '#9b4dff'],
  ['#9b4dff', '#ee45c6', '#ff8a3c'],
  ['#4c6bff', '#9b4dff', '#ee45c6'],
  ['#ff8a3c', '#ee45c6', '#9b4dff'],
  ['#22c7f5', '#3fd99a', '#4c6bff'],
  ['#ee45c6', '#9b4dff', '#22c7f5'],
];

/** A neon tile for a project: the same name always gets the same colours */
export function ProjectThumb({ name, size = 40 }: { name: string; size?: number }) {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const [a, b, c] = THUMBS[hash % THUMBS.length];
  const angle = 100 + (hash % 120);
  const theme = useTheme();
  if (theme === 'workstation') {
    // A keycap: one of five finishes, the same name always gets the same one
    return (
      <span className={`project-thumb ws-key ws-key-${hash % 5}`} style={{ width: size, height: size }} aria-hidden="true">
        <span>{name.replace(/[^a-z0-9]/gi, '').slice(0, 2).toUpperCase() || '?'}</span>
      </span>
    );
  }
  return (
    <span className="project-thumb" style={{ width: size, height: size, background: `linear-gradient(${angle}deg, ${a}, ${b} 55%, ${c})` }} aria-hidden="true">
      <span>{name.replace(/[^a-z0-9]/gi, '').slice(0, 2).toUpperCase() || '?'}</span>
    </span>
  );
}

export function ProjectList({ onOpened, compact }: { onOpened?: () => void; compact?: boolean }) {
  const { projects, projectId, selectProject, refreshProjects, notify } = useWorkspace();
  const [query, setQuery] = useState('');
  const [menuFor, setMenuFor] = useState<Project | null>(null);
  const [copyOf, setCopyOf] = useState<Project | null>(null);
  const { ask, element } = useApproval();
  // The same repository imported more than once: say so, so the extra copies can be removed
  const copies = useMemo(() => {
    const count = new Map<string, number>();
    for (const project of projects) if (project.repo) count.set(project.repo.fullName, (count.get(project.repo.fullName) ?? 0) + 1);
    return count;
  }, [projects]);
  const remove = async (project: Project) => {
    setMenuFor(null);
    try {
      await ask({
        title: `Remove ${project.name}`,
        approvalPath: `/api/v1/projects/${project.id}/remove/approval`,
        actionLabel: 'Remove',
        danger: true,
        run: async (approvalId, confirm) => {
          const result = await post(`/api/v1/projects/${project.id}/remove`, { approvalId, confirm });
          if (project.id === projectId) selectProject(projects.find((item) => item.id !== project.id)?.id ?? null);
          await refreshProjects();
          notify(`Removed ${project.name}.${project.repo ? ' Your GitHub repository is untouched.' : ''}${result.databaseCopiesKeptAt ? ' Saved database copies were kept on the server.' : ''}`, 'success');
        },
      });
    } catch (error) {
      notify((error as Error).message, 'error');
    }
  };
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
          <li key={project.id} className="project-item">
            <button
              className={`project-row${project.id === projectId ? ' on' : ''}`}
              onClick={() => {
                selectProject(project.id);
                onOpened?.();
              }}
            >
              {!compact && <ProjectThumb name={project.name} size={42} />}
              <span className="project-text">
                <span className="project-name">{project.name}</span>
                <span className="project-meta">
                  {project.repo ? project.repo.fullName : 'Local project'}
                  {!compact && project.lastActiveAt ? `, ${timeAgo(project.lastActiveAt)}` : ''}
                </span>
                {project.independent && <span className="own-chip" title={project.origin?.from ? `Copied from ${project.origin.from}` : 'Made in Command Handler'}>Own repo</span>}
                {project.repo && (copies.get(project.repo.fullName) ?? 0) > 1 && <span className="copies-chip">{copies.get(project.repo.fullName)} copies of this repo</span>}
              </span>
              {project.id === projectId && !compact && <span className="status-chip ok">Open</span>}
            </button>
            <button className="row-more" aria-label={`Options for ${project.name}`} onClick={() => setMenuFor(project)}><Icon name="more" size={18} /></button>
          </li>
        ))}
      </ul>
      {projects.length === 0 && <p className="muted small pad">No projects yet. Start a new one, or bring in one of your GitHub repositories.</p>}
      {menuFor && (
        <Dialog title={menuFor.name} onClose={() => setMenuFor(null)}>
          <div className="action-list">
            {menuFor.repo && (
              <a className="btn wide" href={menuFor.repo.htmlUrl ?? `https://github.com/${menuFor.repo.fullName}`} target="_blank" rel="noreferrer"><Icon name="github" size={16} /> Open on GitHub</a>
            )}
            <button className="btn wide" onClick={() => { setCopyOf(menuFor); setMenuFor(null); }}><Icon name="copy" size={16} /> Copy and continue in a new repo</button>
            <button className="btn wide danger" onClick={() => void remove(menuFor)}><Icon name="trash" size={16} /> Remove from Command Handler</button>
            <p className="muted small">Removing deletes this project's copy here, its chats and images. {menuFor.repo ? 'The GitHub repository is never touched, so you can import it again any time.' : 'This project only exists here.'}</p>
          </div>
        </Dialog>
      )}
      {copyOf && <CopyProjectDialog project={copyOf} onClose={() => setCopyOf(null)} />}
      {element}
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
          <button className="icon-btn small" onClick={openImport} title="Add a project" aria-label="Add a project"><Icon name="plus" size={16} /></button>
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
