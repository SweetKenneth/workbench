// Home: the mascot, one command bar with four intents, the open project and, while the agent
// works, a live card you can watch. Everything shown is live state; nothing here is decorative data.
import { plainError, SendNotice, useSendBlocker, type Blocker } from './Readiness';
import { useTheme } from '../theme';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { SyncBanner } from './Sync';
import { get, post } from '../api';
import { useWorkspace } from '../store';
import { Icon, type IconName } from '../icons';
import { Mascot, MOOD_EMOTE, Wordmark, moodFor, type MascotMood } from './Brand';
import { activity, EMOTE, kindOf, phasesFor, runMessages } from './activity';
import { ProjectThumb } from './Sidebar';
import type { Mode, Run } from '../types';
import type { MobileScreen } from './Shell';
import { isAccountProblem, navigate } from './ui';
import { prettyModel } from './Models';

const PLAN_WORDS = /^(plan|ask|review|explain|why|how|what|where|which|should|can|could|is|are|does|do)\b/i;
const BUILD_WORDS = /^(fix|build|add|make|change|update|create|refactor|remove|delete|rename|implement|move|wire|connect|style|write)\b/i;

export function inferMode(text: string, fallback: Mode): Mode {
  const t = text.trim();
  if (PLAN_WORDS.test(t)) return 'plan';
  if (BUILD_WORDS.test(t)) return 'build';
  return fallback;
}

type Intent = 'build' | 'fix' | 'review' | 'ask';
const INTENTS: Array<{ id: Intent; label: string; icon: IconName; mode: Mode; placeholder: string }> = [
  { id: 'build', label: 'Build', icon: 'hammer', mode: 'build', placeholder: 'What should I build?' },
  { id: 'fix', label: 'Fix', icon: 'wrench', mode: 'build', placeholder: 'What’s broken?' },
  { id: 'review', label: 'Review', icon: 'preview', mode: 'plan', placeholder: 'Review this branch, or say what to look at' },
  { id: 'ask', label: 'Ask', icon: 'ask', mode: 'plan', placeholder: 'Ask anything about the code' },
];
const REVIEW_PROMPT = 'Review the changes on this branch: what changed, anything risky, and anything I should test before shipping.';
const AGENT_NAME: Record<string, string> = { claude: 'Claude Code', codex: 'Codex' };

export function Home({ go, openChat }: { go: (screen: MobileScreen) => void; openChat: (prefill?: { text: string; mode: Mode }) => void }) {
  const { project, projectId, run, runs, messages, runStatusText, git, preview, diagnostics, status, stopRun, models } = useWorkspace();
  const [text, setText] = useState('');
  const [intent, setIntent] = useState<Intent>(() => (localStorage.getItem('wb.intent') as Intent) || 'build');
  const [busy, setBusy] = useState(false);
  const [style, setStyle] = useState<'friendly' | 'detailed'>('friendly');
  const area = useRef<HTMLTextAreaElement>(null);
  const chosen = INTENTS.find((item) => item.id === intent) ?? INTENTS[0];
  const last = useMemo(() => [...runs].sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0] ?? null, [runs]);
  const mood = moodFor(run, last);
  const changes = git ? git.ahead + git.uncommitted.length : 0;
  const failing = diagnostics && diagnostics.ok === false ? diagnostics.errorCount : 0;
  const errorsPrompt = failing && diagnostics?.errors?.length
    ? `Fix these errors without changing behavior beyond what is needed:\n${diagnostics.errors.slice(0, 25).map((e: any) => `${e.file}:${e.line}:${e.column} ${e.code} ${e.message}`).join('\n')}`
    : '';
  const fallbackPrompt = intent === 'review' ? REVIEW_PROMPT : intent === 'fix' ? errorsPrompt : '';
  const prompt = text.trim() || fallbackPrompt;
  const live = useMemo(() => (run ? runMessages(messages, run.id) : null), [messages, run]);
  const lastStep = live?.steps[live.steps.length - 1];
  const agentReady = Boolean(project && status?.agents?.[project.settings.agent]?.signedIn);
  const agent = project?.settings.agent ?? 'claude';
  const modelName = models[agent]?.models.find((item) => item.id === project?.settings.model)?.name
    ?? (project?.settings.model ? (project.settings.model === 'auto' ? 'Auto' : prettyModel(project.settings.model)) : runs.find((item) => item.agent === agent && !item.model && item.modelName)?.modelName ?? 'default model');

  useEffect(() => {
    get('/api/v1/settings/reply-style').then((result) => setStyle(result.style)).catch(() => undefined);
  }, []);

  function pick(next: Intent) {
    setIntent(next);
    try { localStorage.setItem('wb.intent', next); } catch { /* private mode */ }
    area.current?.focus();
  }

  const blocker = useSendBlocker();
  const [failed, setFailed] = useState<Blocker | null>(null);

  async function send() {
    if (!projectId || !project || !prompt || busy || run || blocker) return;
    setBusy(true);
    setFailed(null);
    try {
      await post(`/api/v1/projects/${projectId}/runs`, {
        prompt, mode: chosen.mode, agent: project.settings.agent, model: project.settings.model ?? null, effort: project.settings.effort ?? null, images: [], selection: null,
      });
      setText('');
      openChat();
    } catch (error) {
      setFailed(plainError((error as Error).message));
    } finally {
      setBusy(false);
    }
  }
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void send(); }
  };

  const signedOutReason = !run && last?.status === 'failed' && isAccountProblem(last.errors?.[0]) ? last.errors[0] : null;
  const says = signedOutReason
    ? { title: 'I’m signed out. 🔑', sub: 'Sign in again in Agents and I’ll get right back to work.' }
    : speech(mood, project?.name ?? null, run, lastStep ? activity(lastStep) : runStatusText);
  const emote = run ? EMOTE[kindOf(lastStep)] : MOOD_EMOTE[mood];
  // On the Workstation's green screen, emoji would break the display: it shows words only
  const lcd = useTheme() === 'workstation';
  const plain = (line: string) => (lcd ? line.replace(/\s*\p{Extended_Pictographic}\uFE0F?/gu, '').trim() : line);

  return (
    <div className="home">
      <header className="home-head">
        <Wordmark size="sm" />
        {project && (
          <button className={`status-pill ${agentReady ? 'ok' : 'bad'}`} onClick={() => go('agents')}>
            <i className="live-dot on" /> {agentReady ? `${AGENT_NAME[agent]} ready` : `Sign in ${AGENT_NAME[agent]}`}
          </button>
        )}
      </header>

      <div className="home-scroll">
        <section className="hero">
          <p className={`bubble-ch mood-${mood}`} aria-live="polite">
            {plain(says.title)}
            {says.sub && <span className="bubble-sub">{plain(says.sub)}</span>}
          </p>
          <Mascot mood={mood} className="hero-mascot" emote={emote} />
        </section>

        {project ? (
          <>
            {blocker ? <SendNotice blocker={blocker} /> : failed ? <SendNotice blocker={failed} onDismiss={() => setFailed(null)} /> : null}
            <div className={`command ${chosen.mode}${run ? ' busy' : ''}`}>
              <Icon name="sparkle" size={18} className="command-spark" />
              <textarea ref={area} rows={text.includes('\n') ? 4 : 1} value={text} onChange={(e) => { setText(e.target.value); setFailed(null); }} onKeyDown={onKey}
                placeholder={run ? 'The agent is working. Watch it below.' : intent === 'fix' && failing ? `Fix the ${failing} error${failing === 1 ? '' : 's'}, or say what’s broken` : chosen.placeholder}
                disabled={Boolean(run)} aria-label="Command" />
              <button className="command-send" onClick={() => void send()} disabled={!prompt || busy || Boolean(run) || Boolean(blocker)} aria-label={`Send: ${chosen.label}`}>
                <Icon name="send" size={18} />
              </button>
            </div>

            <nav className="quick" aria-label="What to do">
              {INTENTS.map((item) => (
                <button key={item.id} onClick={() => pick(item.id)} className={`tint-${item.id}${intent === item.id ? ' on' : ''}${item.id === 'fix' && failing ? ' hot' : ''}`} aria-pressed={intent === item.id} disabled={Boolean(run)}>
                  <span className="quick-icon"><Icon name={item.icon} size={22} /></span>
                  <span>{item.label}</span>
                  {item.id === 'fix' && failing > 0 && <i className="quick-badge">{failing}</i>}
                </button>
              ))}
              <button className="tint-deploy" onClick={() => go('ship')}>
                <span className="quick-icon"><Icon name="rocket" size={22} /></span>
                <span>Deploy</span>
              </button>
            </nav>

            <button className="run-config" onClick={() => go('agents')}>
              <span>🤖 {AGENT_NAME[agent]}, {modelName}</span>
              <span>{style === 'friendly' ? '💬 Plain English' : '🧰 Full detail'}</span>
              <Icon name="chevron" size={14} />
            </button>

            {!run && <SyncBanner />}

            {run && live ? (
              <WorkCard run={run} steps={live.steps} hasNotes={live.notes.length > 0} mood={mood} onWatch={() => openChat()} onStop={() => void stopRun()} />
            ) : last ? (
              <LastRun run={last} onOpen={() => openChat()} onPreview={() => go('preview')} onFix={() => pick('fix')} />
            ) : null}

            <button className="plate project-plate" onClick={() => go('projects')}>
              <ProjectThumb name={project.name} size={44} />
              <span className="plate-main">
                <span className="plate-kicker">Active project</span>
                <span className="plate-title">{project.name}</span>
                <span className="plate-meta">
                  {git?.mode === 'base' && git.base ? <><Icon name="github" size={13} /> <code>{git.base}</code></> : <><Icon name="branch" size={13} /> <code>{git?.branch ?? '…'}</code></>}
                  {changes > 0 && <span className="plate-count">{changes} {git?.mode === 'base' ? 'to send' : changes === 1 ? 'change' : 'changes'}</span>}
                  {changes === 0 && git?.mode === 'base' && git.base && git.behind === 0 && !git.merging && <span className="plate-ok">✓ on GitHub</span>}
                </span>
              </span>
              <span className={`status-chip ${preview.status === 'running' ? 'ok' : preview.status === 'starting' ? 'warm' : ''}`}>
                {preview.status === 'running' ? '● Dev server ready' : preview.status === 'starting' ? 'Starting…' : 'Preview off'}
              </span>
            </button>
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

function speech(mood: MascotMood, name: string | null, run: Run | null, now: string): { title: string; sub?: string } {
  if (!name) return { title: 'Hi! Open a project and I’ll get to work. ✨' };
  if (run) return { title: `${now || '💭 Working'}…`, sub: `${run.mode === 'plan' ? 'Planning' : 'Building'} on ${name}` };
  if (mood === 'done') return { title: 'All done! ✅', sub: 'Want to see it in the preview?' };
  if (mood === 'trouble') return { title: 'Something needs fixing.', sub: 'Tap Fix and I’ll take care of it.' };
  return { title: `Ready for your next command, ${name}? ✨` };
}

function WorkCard({ run, steps, hasNotes, mood, onWatch, onStop }: { run: Run; steps: Parameters<typeof phasesFor>[1]; hasNotes: boolean; mood: MascotMood; onWatch: () => void; onStop: () => void }) {
  const phases = phasesFor(run, steps, hasNotes);
  const done = phases.filter((phase) => phase.state === 'done').length;
  const lastStep = steps[steps.length - 1];
  return (
    <section className="plate work-plate">
      <div className="work-plate-top">
        <Mascot mood={mood} size="sm" emote={EMOTE[kindOf(lastStep)]} />
        <div className="plate-main">
          <span className="plate-kicker"><i className="live-dot on" /> Command Handler is working…</span>
          <span className="plate-title">{run.mode === 'plan' ? 'Planning your changes' : 'Coding your changes'}</span>
          <span className="plate-meta">{run.modelName ?? AGENT_NAME[run.agent]}</span>
        </div>
      </div>
      <div className="phase-bar" aria-hidden="true"><span style={{ width: `${Math.round(((done + 0.5) / phases.length) * 100)}%` }} /></div>
      <ol className="phase-list">
        {phases.map((phase) => (
          <li key={phase.id} className={phase.state}>
            <span className="phase-mark">{phase.state === 'done' ? <Icon name="check" size={12} /> : null}</span>
            {phase.label}{phase.state === 'now' ? '…' : ''}
          </li>
        ))}
      </ol>
      <div className="row-actions">
        <button className="btn primary" onClick={onWatch}>👀 Watch it work</button>
        <button className="btn stop" onClick={onStop}><Icon name="stop" size={13} /> Stop</button>
      </div>
    </section>
  );
}

function LastRun({ run, onOpen, onPreview, onFix }: { run: Run; onOpen: () => void; onPreview: () => void; onFix: () => void }) {
  const failed = run.status === 'failed' || run.diagnostics?.ok === false;
  const tone = run.status === 'succeeded' && !failed ? 'ok' : failed ? 'bad' : '';
  const emoji = tone === 'ok' ? '✅' : tone === 'bad' ? '⚠️' : '⏹️';
  return (
    <section className={`plate last-plate ${tone}`} onClick={onOpen} role="button" tabIndex={0} onKeyDown={(e) => { if (e.key === 'Enter') onOpen(); }}>
      <span className="plate-kicker">Last run, {timeAgo(run.finishedAt ?? run.startedAt)}{run.modelName ? `, ${run.modelName}` : ''}</span>
      <span className="plate-title">{emoji} {summaryOf(run)}</span>
      <p className="plate-prompt">{run.prompt}</p>
      <div className="row-actions" onClick={(e) => e.stopPropagation()}>
        {failed && isAccountProblem(run.errors[0]) ? <button className="btn primary small" onClick={() => navigate('agents')}>🔑 Sign in again</button>
          : failed ? <button className="btn primary small" onClick={onFix}>🔧 Fix it</button>
          : run.mode === 'build' && run.changedFiles.length > 0 ? <button className="btn primary small" onClick={onPreview}>👀 Open preview</button>
          : <button className="btn primary small" onClick={onOpen}>📋 Read the {run.mode === 'plan' ? 'plan' : 'reply'}</button>}
      </div>
    </section>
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
