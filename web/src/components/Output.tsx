import { useWorkspace } from '../store';
import { Icon, type IconName } from '../icons';
import { Preview } from './Preview';
import { CodeView } from './CodeView';
import { Changes } from './Changes';
import { Checks } from './Checks';
import { Logs } from './Logs';
import { History } from './History';
import { Ship } from './Ship';
import { Database } from './Database';
import { Studio } from './Studio';
import { Empty } from './ui';

export type OutputTab = 'preview' | 'code' | 'changes' | 'checks' | 'logs' | 'history' | 'ship' | 'database' | 'studio';

const TABS: Array<{ id: OutputTab; label: string; icon: IconName }> = [
  { id: 'preview', label: 'Preview', icon: 'preview' },
  { id: 'code', label: 'Code', icon: 'code' },
  { id: 'changes', label: 'Changes', icon: 'branch' },
  { id: 'checks', label: 'Checks', icon: 'check' },
  { id: 'logs', label: 'Logs', icon: 'terminal' },
  { id: 'history', label: 'History', icon: 'history' },
  { id: 'ship', label: 'Ship', icon: 'ship' },
  { id: 'database', label: 'Database', icon: 'database' },
  { id: 'studio', label: 'Images', icon: 'image' },
];

export function Output({ tab, onTab, mobile }: { tab: OutputTab; onTab: (tab: OutputTab) => void; mobile?: boolean }) {
  const { project, git, previewErrors, diagnostics } = useWorkspace();
  if (!project) return <Empty icon="preview" title="Nothing to show yet">Open a project to see its preview, code and changes.</Empty>;
  const badge = (id: OutputTab) => {
    if (id === 'changes' && git && git.ahead + git.uncommitted.length > 0) return git.ahead + git.uncommitted.length;
    if (id === 'checks' && diagnostics && diagnostics.ok === false) return diagnostics.errorCount;
    if (id === 'logs' && previewErrors.length) return previewErrors.length;
    return null;
  };
  return (
    <div className="output">
      {!mobile && (
        <nav className="output-tabs scroll-x" role="tablist" aria-label="Output">
          {TABS.map((item) => {
            const count = badge(item.id);
            return (
              <button key={item.id} role="tab" aria-selected={tab === item.id} className={tab === item.id ? 'on' : ''} onClick={() => onTab(item.id)}>
                <Icon name={item.icon} size={15} />
                {item.label}
                {count ? <span className={`badge${item.id === 'changes' ? '' : ' bad'}`}>{count}</span> : null}
              </button>
            );
          })}
        </nav>
      )}
      <div className="output-body">
        {tab === 'preview' && <Preview mobile={mobile} />}
        {tab === 'code' && <CodeView mobile={mobile} />}
        {tab === 'changes' && <Changes />}
        {tab === 'checks' && <Checks />}
        {tab === 'logs' && <Logs />}
        {tab === 'history' && <History />}
        {tab === 'ship' && <Ship />}
        {tab === 'database' && <Database />}
        {tab === 'studio' && <Studio />}
      </div>
    </div>
  );
}
