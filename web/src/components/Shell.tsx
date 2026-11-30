import { useEffect, useState } from 'react';
import { useWorkspace } from '../store';
import { Icon } from '../icons';
import { Resizer, useKeyboardInset, useMedia, usePersistentNumber } from './ui';
import { Sidebar } from './Sidebar';
import { Chat } from './Chat';
import { Output, type OutputTab } from './Output';
import { ProjectPanel } from './ProjectPanel';
import { ImportDialog } from './ImportDialog';
import { SettingsDialog } from './SettingsDialog';

export type MobileView = 'chat' | 'preview' | 'code' | 'project';

export function Shell({ onSignedOut }: { onSignedOut: () => void }) {
  const mobile = useMedia('(max-width: 820px), (max-height: 500px) and (pointer: coarse)');
  const [importing, setImporting] = useState(false);
  const [settings, setSettings] = useState(false);
  useKeyboardInset();
  const shared = { openImport: () => setImporting(true), openSettings: () => setSettings(true) };

  return (
    <>
      {mobile ? <MobileShell {...shared} /> : <DesktopShell {...shared} />}
      {importing && <ImportDialog onClose={() => setImporting(false)} />}
      {settings && <SettingsDialog onClose={() => setSettings(false)} onSignedOut={onSignedOut} />}
      <Toasts />
    </>
  );
}

function DesktopShell({ openImport, openSettings }: { openImport: () => void; openSettings: () => void }) {
  const [left, resizeLeft] = usePersistentNumber('wb.leftWidth', 272, 200, 420);
  const [right, resizeRight] = usePersistentNumber('wb.rightWidth', Math.round(window.innerWidth * 0.42), 360, Math.round(window.innerWidth * 0.68));
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('wb.sidebar') === 'closed');
  const [tab, setTab] = useState<OutputTab>('preview');
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      if (mod && event.key === 'b') {
        event.preventDefault();
        setCollapsed((value) => {
          localStorage.setItem('wb.sidebar', value ? 'open' : 'closed');
          return !value;
        });
      }
      if (mod && event.key === 'p') {
        event.preventDefault();
        setTab('code');
      }
      if (mod && event.shiftKey && (event.key === 'd' || event.key === 'D')) {
        event.preventDefault();
        setTab('changes');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div className="desktop" style={{ gridTemplateColumns: `${collapsed ? '0px' : `${left}px`} ${collapsed ? '0px' : '1px'} minmax(360px, 1fr) 1px ${right}px` }}>
      <aside className="pane sidebar-pane" hidden={collapsed}>
        <Sidebar openImport={openImport} openSettings={openSettings} onOpenFile={() => setTab('code')} onOpenHistory={() => setTab('history')} />
      </aside>
      {collapsed ? <div /> : <Resizer side="left" onResize={resizeLeft} />}
      <section className="pane chat-pane">
        <Chat
          onToggleSidebar={() => setCollapsed((value) => {
            localStorage.setItem('wb.sidebar', value ? 'open' : 'closed');
            return !value;
          })}
          onShowTab={setTab}
        />
      </section>
      <Resizer side="right" onResize={resizeRight} />
      <section className="pane output-pane">
        <Output tab={tab} onTab={setTab} />
      </section>
    </div>
  );
}

function MobileShell({ openImport, openSettings }: { openImport: () => void; openSettings: () => void }) {
  const { project, run } = useWorkspace();
  const [view, setView] = useState<MobileView>(() => (localStorage.getItem('wb.mobileView') as MobileView) || 'chat');
  const [codeTab, setCodeTab] = useState<OutputTab>('code');
  const go = (next: MobileView) => {
    setView(next);
    try {
      localStorage.setItem('wb.mobileView', next);
    } catch {
      /* private mode */
    }
  };
  const effectiveView = project ? view : 'project';
  const tabs: Array<{ id: MobileView; label: string; icon: Parameters<typeof Icon>[0]['name'] }> = [
    { id: 'chat', label: 'Chat', icon: 'chat' },
    { id: 'preview', label: 'Preview', icon: 'preview' },
    { id: 'code', label: 'Code', icon: 'code' },
    { id: 'project', label: 'Project', icon: 'project' },
  ];
  return (
    <div className="mobile">
      <main className="mobile-view">
        {effectiveView === 'chat' && <Chat mobile onShowTab={(tab) => { if (tab === 'preview') go('preview'); else { setCodeTab(tab); go('code'); } }} />}
        {effectiveView === 'preview' && <Output tab="preview" onTab={() => undefined} mobile />}
        {effectiveView === 'code' && (
          <div className="mobile-code">
            <div className="segmented scroll-x" role="tablist">
              {(['code', 'changes', 'checks', 'logs'] as OutputTab[]).map((tab) => (
                <button key={tab} role="tab" aria-selected={codeTab === tab} className={codeTab === tab ? 'on' : ''} onClick={() => setCodeTab(tab)}>
                  {{ code: 'Files', changes: 'Changes', checks: 'Checks', logs: 'Logs' }[tab as 'code']}
                </button>
              ))}
            </div>
            <Output tab={codeTab} onTab={setCodeTab} mobile />
          </div>
        )}
        {effectiveView === 'project' && <ProjectPanel openImport={openImport} openSettings={openSettings} onOpened={() => go('chat')} />}
      </main>
      <nav className="tabbar" aria-label="Views">
        {tabs.map((tab) => (
          <button key={tab.id} className={effectiveView === tab.id ? 'on' : ''} onClick={() => go(tab.id)} disabled={!project && tab.id !== 'project'} aria-current={effectiveView === tab.id}>
            <Icon name={tab.icon} size={22} />
            <span>{tab.label}</span>
            {tab.id === 'chat' && run && <i className="tab-dot" aria-label="Agent running" />}
          </button>
        ))}
      </nav>
    </div>
  );
}

function Toasts() {
  const { toasts, dismissToast } = useWorkspace();
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className={`toast ${toast.tone}`} onClick={() => dismissToast(toast.id)}>
          {toast.text}
        </div>
      ))}
    </div>
  );
}
