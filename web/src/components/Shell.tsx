import { useEffect, useState } from 'react';
import { useWorkspace } from '../store';
import { Icon } from '../icons';
import { Resizer, ScreenBoundary, useMedia, usePersistentNumber } from './ui';
import { Sidebar } from './Sidebar';
import { Chat } from './Chat';
import { Output, type OutputTab } from './Output';
import { Home } from './Home';
import { MusicDock } from './Music';
import { BuildScreen, isSetupScreen, MoreScreen, ProjectsScreen, ScreenHeader, SetupScreen } from './Screens';
import { AddProjectDialog } from './AddProject';
import { SettingsDialog } from './SettingsDialog';
import { UpdateOverlay } from './Updates';


export function Shell({ onSignedOut }: { onSignedOut: () => void }) {
  const mobile = useMedia('(max-width: 820px), (max-height: 500px) and (pointer: coarse)');
  const [importing, setImporting] = useState(false);
  const [settings, setSettings] = useState(false);
  const shared = { openImport: () => setImporting(true), openSettings: () => setSettings(true) };

  return (
    <>
      {mobile ? <MobileShell openImport={shared.openImport} onSignedOut={onSignedOut} /> : <DesktopShell {...shared} />}
      {importing && <AddProjectDialog onClose={() => setImporting(false)} />}
      {settings && <SettingsDialog onClose={() => setSettings(false)} onSignedOut={onSignedOut} />}
      <Toasts />
      <MusicDock />
      <UpdateOverlay />
    </>
  );
}

function DesktopShell({ openImport, openSettings }: { openImport: () => void; openSettings: () => void }) {
  const [left, resizeLeft] = usePersistentNumber('wb.leftWidth', 272, 200, 420);
  const [right, resizeRight] = usePersistentNumber('wb.rightWidth', Math.round(window.innerWidth * 0.42), 360, Math.round(window.innerWidth * 0.68));
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('wb.sidebar') === 'closed');
  const [tab, setTab] = useState<OutputTab>('preview');
  useEffect(() => {
    const onNavigate = (event: Event) => {
      const screen = (event as CustomEvent<string>).detail;
      if (['agents', 'knowledge', 'connections', 'projectsettings', 'updates', 'security'].includes(screen)) openSettings();
      else if (screen !== 'chat' && screen !== 'home') setTab(screen as OutputTab);
    };
    window.addEventListener('wb:navigate', onNavigate);
    return () => window.removeEventListener('wb:navigate', onNavigate);
  }, [openSettings]);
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
        <ScreenBoundary resetKey={tab}><Output tab={tab} onTab={setTab} /></ScreenBoundary>
      </section>
    </div>
  );
}

export type MobileTab = 'home' | 'projects' | 'chat' | 'build' | 'more';
export type MobileScreen = MobileTab | 'code' | 'changes' | 'checks' | 'logs' | 'preview' | 'history' | 'ship' | 'database' | 'studio' | 'agents' | 'knowledge' | 'connections' | 'projectsettings' | 'updates' | 'security' | 'music';
const TABS: Array<{ id: MobileTab; label: string; icon: Parameters<typeof Icon>[0]['name'] }> = [
  { id: 'home', label: 'Home', icon: 'home' },
  { id: 'projects', label: 'Projects', icon: 'project' },
  { id: 'chat', label: 'Chat', icon: 'chat' },
  { id: 'build', label: 'Build', icon: 'hammer' },
  { id: 'more', label: 'More', icon: 'more' },
];
const TITLES: Record<string, string> = { code: 'Code', changes: 'Changes', checks: 'Checks', logs: 'Logs', preview: 'Preview', history: 'History', ship: 'Ship and deploy', database: 'Database', studio: 'Image Studio' };

function MobileShell({ openImport, onSignedOut }: { openImport: () => void; onSignedOut: () => void }) {
  const { project, run } = useWorkspace();
  const [screen, setScreen] = useState<MobileScreen>(() => (localStorage.getItem('wb.mobileScreen') as MobileScreen) || 'home');
  const [parent, setParent] = useState<MobileTab>('more');
  const [prefill, setPrefill] = useState<{ text: string; mode: 'plan' | 'build'; nonce: number } | null>(null);
  const go = (next: MobileScreen) => {
    if (!TABS.some((t) => t.id === next)) setParent(TABS.some((t) => t.id === screen) ? (screen as MobileTab) : parent);
    setScreen(next);
    try { localStorage.setItem('wb.mobileScreen', next); } catch { /* private mode */ }
  };
  useEffect(() => {
    const onNavigate = (event: Event) => go((event as CustomEvent<string>).detail as MobileScreen);
    window.addEventListener('wb:navigate', onNavigate);
    return () => window.removeEventListener('wb:navigate', onNavigate);
  });
  const openChat = (fill?: { text: string; mode: 'plan' | 'build' }) => {
    if (fill) setPrefill({ ...fill, nonce: Date.now() });
    go('chat');
  };
  const needsProject = !['home', 'projects', 'more', 'agents', 'connections', 'security', 'music', 'knowledge', 'updates'].includes(screen);
  const current: MobileScreen = !project && needsProject ? 'home' : screen;
  const activeTab: MobileTab = TABS.some((t) => t.id === current) ? (current as MobileTab) : parent;
  return (
    <div className="mobile">
      <main className="mobile-view">
        <ScreenBoundary resetKey={current}>
        {current === 'home' && <Home go={go} openChat={openChat} />}
        {current === 'projects' && <ProjectsScreen openImport={openImport} onOpened={() => go('home')} />}
        {current === 'chat' && <Chat mobile prefill={prefill} onShowTab={(tab) => go(tab)} />}
        {current === 'build' && <BuildScreen go={go} />}
        {current === 'more' && <MoreScreen go={go} />}
        {isSetupScreen(current) && <SetupScreen id={current} onBack={() => go(parent)} onSignedOut={onSignedOut} />}
        {TITLES[current] && (
          <div className="screen">
            <ScreenHeader title={TITLES[current]} onBack={() => go(parent)} />
            <div className="screen-body"><Output tab={current as OutputTab} onTab={(tab) => go(tab)} mobile /></div>
          </div>
        )}
        </ScreenBoundary>
      </main>
      <nav className="tabbar" aria-label="Views">
        {TABS.map((tab) => (
          <button key={tab.id} className={activeTab === tab.id ? 'on' : ''} onClick={() => go(tab.id)} disabled={!project && (tab.id === 'chat' || tab.id === 'build')} aria-current={activeTab === tab.id}>
            <Icon name={tab.icon} size={22} strokeWidth={tab.id === 'more' ? 2.8 : 1.6} />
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
