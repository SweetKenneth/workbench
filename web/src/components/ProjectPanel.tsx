// Mobile "Project" view: switch projects, branch and shipping, history, database, settings.
import { useState } from 'react';
import { useWorkspace } from '../store';
import { Icon } from '../icons';
import { ProjectList } from './Sidebar';
import { History } from './History';
import { Ship } from './Ship';
import { Database } from './Database';

type Section = 'projects' | 'ship' | 'history' | 'database';

export function ProjectPanel({ openImport, openSettings, onOpened }: { openImport: () => void; openSettings: () => void; onOpened: () => void }) {
  const { project, status } = useWorkspace();
  const [section, setSection] = useState<Section>(project ? 'ship' : 'projects');
  const sections: Array<{ id: Section; label: string }> = [
    { id: 'projects', label: 'Projects' },
    { id: 'ship', label: 'Ship' },
    { id: 'history', label: 'History' },
    { id: 'database', label: 'Database' },
  ];
  return (
    <div className="project-panel">
      <header className="mobile-head">
        <div>
          <span className="wordmark">Workbench</span>
          {project && <p className="muted small">{project.name}</p>}
        </div>
        <span className={`engine-dot ${status?.engine?.ok ? 'ok' : 'down'}`} title={status?.engine?.ok ? 'Engine connected' : 'Engine offline'} />
        <button className="icon-btn" onClick={openSettings} aria-label="Settings"><Icon name="settings" /></button>
      </header>
      <div className="segmented scroll-x" role="tablist">
        {sections.map((item) => (
          <button key={item.id} role="tab" aria-selected={section === item.id} className={section === item.id ? 'on' : ''} disabled={!project && item.id !== 'projects'} onClick={() => setSection(item.id)}>{item.label}</button>
        ))}
      </div>
      <div className="panel-scroll">
        {section === 'projects' && (
          <>
            <ProjectList onOpened={onOpened} />
            <div className="pad"><button className="btn primary wide" onClick={openImport}><Icon name="github" size={16} /> Import from GitHub</button></div>
          </>
        )}
        {section === 'ship' && <Ship />}
        {section === 'history' && <History />}
        {section === 'database' && <Database />}
      </div>
    </div>
  );
}
