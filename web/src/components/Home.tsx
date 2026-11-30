// Home: the mascot, one command bar, five quick actions, the open project and what the agent
// is doing right now. Everything shown is live state; nothing here is decorative data.
import { useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { post } from '../api';
import { useWorkspace } from '../store';
import { Icon, type IconName } from '../icons';
import { Mascot, Wordmark, moodFor, type MascotMood } from './Brand';
import type { Mode } from '../types';
import type { MobileScreen } from './Shell';

const PLAN_WORDS = /^(plan|ask|review|explain|why|how|what|where|which|should|can|could|is|are|does|do)\b/i;
const BUILD_WORDS = /^(fix|build|add|make|change|update|create|refactor|remove|delete|rename|implement|move|wire|connect|style|write)\b/i;

export function inferMode(text: string, fallback: Mode): Mode {
  const t = text.trim();
  if (PLAN_WORDS.test(t)) return 'plan';
  if (BUILD_WORDS.test(t)) return 'build';
  return fallback;
}

const SAYS: Record<MascotMood, string> = {
  idle: 'Ready for your next command.',
  working: 'Working on your changes.',
  planning: 'Thinking it through first.',
  done: 'Done. Want to look at the preview?',
  trouble: 'Something needs fixing. Tap Fix and I will take it from there.',
};

export function Home({ go, openChat, openSettings }: { go: (screen: MobileScreen) => void; openChat: (prefill?: { text: string; mode: Mode }) => void; openSettings: () => void }) {
  const { project, projectId, run, runs, runStatusText, git, preview, diagnostics, status, notify, stopRun } = useWorkspace();
  const [text, setText] = useState('');
  const [override, setOverride] = useState<Mode | null>(null);
  const [busy, setBusy] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const stored = (localStorage.getItem('wb.mode') as Mode) || 'plan';
  const mode = override ?? inferMode(text, stored);
  const last = useMemo(() => [...runs].sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0] ?? null, [runs]);
  const mood = moodFor(run, last);
  const changes = git ? git.ahead + git.uncommitted.length : 0;
  const blocked = mode === 'build' && git?.isProtected && project?.source === 'github';
  const failing = diagnostics && diagnostics.ok === false ? diagnostics.errorCount : 0;

  async function send() {
    if (!projectId || !project || !text.trim() || busy || run) return;
    if (blocked) { notify(`You are on ${git?.branch}. Start a working branch before building.`, 'error'); return; }
    setBusy(true);
    try {
      await post(`/api/v1/projects/${projectId}/runs`, {
        prompt: text.trim(), mode, agent: project.settings.agent, model: project.settings.model ?? null, effort: project.settings.effort ?? null, images: [], selection: null,
      });
      try { localStorage.setItem('wb.mode', mode); } catch { /* private mode */ }
      setText('');
      setOverride(null);
      openChat();
    } catch (error) {
      notify((error as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void send(); }
  };

  const actions: Array<{ id: string; label: string; icon: IconName; act: () => void; hot?: boolean }> = [
    { id: 'build', label: 'Build', icon: 'hammer', act: () => go('build') },
    {
      id: 'fix', label: 'Fix', icon: 'wrench', hot: failing > 0,
      act: () => openChat(failing && diagnostics?.errors?.length
        ? { text: `Fix these errors without changing behavior beyond what is needed:\n${diagnostics.errors.slice(0, 25).map((e: any) => `${e.file}:${e.line}:${e.column} ${e.code} ${e.message}`).join('\n')}`, mode: 'build' }
        : { text: 'Fix ', mode: 'build' }),
    },
    { id: 'review', label: 'Review', icon: 'preview', act: () => openChat({ text: 'Review the changes on this branch: what changed, anything risky, and anything I should test before shipping.', mode: 'plan' }) },
    { id: 'deploy', label: 'Deploy', icon: 'rocket', act: () => go('ship') },
    { id: 'ask', label: 'Ask', icon: 'ask', act: () => openChat({ text: '', mode: 'plan' }) },
  ];

  return (
    <div className="home">
      <header className="home-head">
        <Wordmark size="sm" />
        <span className={`engine-dot ${status?.engine?.ok ? 'ok' : 'down'}`} title={status?.engine?.ok ? 'Engine connected' : 'Engine offline'} />
        <button className="icon-btn" onClick={openSettings} aria-label="Settings"><Icon name="settings" /></button>
      </header>

      <div className="home-scroll">
        <section className="hero">
          <p className={`bubble-ch mood-${mood}`} aria-live="polite">
            {mood === 'working' || mood === 'planning' ? (runStatusText || SAYS[mood]) : project ? SAYS[mood] : 'Open a project to get started.'}
            {project && mood === 'idle' && <span className="bubble-sub">{project.name} is open.</span>}
          </p>
          <Mascot mood={mood} className="hero-mascot" />
        </section>

        {project ? (
          <>
            <div className={`command ${mode}${run ? ' busy' : ''}`}>
              <Icon name="sparkle" size={18} className="command-spark" />
              <textarea ref={area} rows={text.includes('\n') ? 4 : 1} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKey}
                placeholder={run ? 'The agent is working. Watch it in Chat.' : 'Give me a command…'} disabled={Boolean(run)} aria-label="Command" />
              <button className={`mode-chip ${mode}`} onClick={() => setOverride(mode === 'plan' ? 'build' : 'plan')} aria-label={`Mode: ${mode}. Tap to switch.`} disabled={Boolean(run)}>
                {mode === 'plan' ? 'Plan' : 'Build'}
              </button>
              <button className="command-send" onClick={() => void send()} disabled={!text.trim() || busy || Boolean(run)} aria-label="Send">
                <Icon name="send" size={18} />
              </button>
            </div>
            {blocked && text.trim() && <p className="command-note">You are on <code>{git?.branch}</code>. Start a working branch (Deploy, then Branch) before building, or switch to Plan.</p>}

            <nav className="quick" aria-label="Quick actions">
              {actions.map((a) => (
                <button key={a.id} onClick={a.act} className={a.hot ? 'hot' : ''} disabled={Boolean(run) && a.id !== 'build' && a.id !== 'deploy'}>
                  <span className="quick-icon"><Icon name={a.icon} size={21} /></span>
                  <span>{a.label}</span>
                  {a.hot && <i className="quick-badge">{failing}</i>}
                </button>
              ))}
            </nav>

            <button className="plate project-plate" onClick={() => go('projects')}>
              <span className="plate-icon"><Icon name="project" size={20} /></span>
              <span className="plate-main">
                <span className="plate-kicker">Active project</span>
                <span className="plate-title">{project.name}</span>
                <span className="plate-meta">
                  <Icon name="branch" size={13} /> <code>{git?.branch ?? '…'}</code>
                  {changes > 0 && <span className="plate-count">{changes} change{changes === 1 ? '' : 's'}</span>}
                </span>
              </span>
              <span className={`status-chip ${preview.status === 'running' ? 'ok' : preview.status === 'starting' ? 'warm' : ''}`}>
                {preview.status === 'running' ? 'Dev server ready' : preview.status === 'starting' ? 'Starting' : 'Preview off'}
              </span>
            </button>

            {run ? (
              <section className="plate run-plate">
                <div className="spectrum-line moving" />
                <div className="run-plate-body">
                  <Mascot mood={mood} size="sm" />
                  <div className="plate-main">
                    <span className="plate-kicker">{run.mode === 'plan' ? 'Planning' : 'Building'} with {run.agent === 'claude' ? 'Claude Code' : 'Codex'}</span>
                    <span className="plate-title">{runStatusText || 'Working…'}</span>
                    <span className="plate-meta">Started {new Date(run.startedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span>
                  </div>
                </div>
                <div className="row-actions">
                  <button className="btn primary" onClick={() => openChat()}>Watch</button>
                  <button className="btn stop" onClick={() => void stopRun()}>Stop</button>
                </div>
              </section>
            ) : last ? (
              <section className={`plate last-plate ${last.status === 'succeeded' && (!last.diagnostics || last.diagnostics.ok) ? 'ok' : last.status === 'failed' || last.diagnostics?.ok === false ? 'bad' : ''}`}>
                <span className="plate-kicker">Last run, {timeAgo(last.finishedAt ?? last.startedAt)}</span>
                <span className="plate-title">{summaryOf(last)}</span>
                <p className="plate-prompt">{last.prompt}</p>
                <div className="row-actions">
                  {last.mode === 'build' && <button className="btn small" onClick={() => go('changes')}>Review changes</button>}
                  <button className="btn small" onClick={() => go('preview')}>Open preview</button>
                  <button className="btn small ghost" onClick={() => openChat()}>Chat</button>
                </div>
              </section>
            ) : null}
          </>
        ) : (
          <div className="home-empty">
            <button className="btn primary wide" onClick={() => go('projects')}>Choose a project</button>
          </div>
        )}
      </div>
    </div>
  );
}

function summaryOf(run: { status: string; mode: string; changedFiles: string[]; diagnostics: { ok: boolean; errorCount: number } | null; planVerified: boolean | null }) {
  if (run.status === 'running') return 'Running';
  if (run.status === 'stopped') return 'Stopped';
  if (run.status === 'failed') return 'Did not finish';
  if (run.mode === 'plan') return run.planVerified === false ? 'Plan ready, but files changed' : 'Plan ready';
  const files = `${run.changedFiles.length} file${run.changedFiles.length === 1 ? '' : 's'} changed`;
  if (run.diagnostics && !run.diagnostics.ok) return `${files}, ${run.diagnostics.errorCount} error${run.diagnostics.errorCount === 1 ? '' : 's'}`;
  return run.diagnostics ? `${files}, checks passed` : files;
}

function timeAgo(iso: string) {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}
