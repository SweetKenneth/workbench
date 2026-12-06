import { useEffect, useMemo, useRef, useState } from 'react';
import { post } from '../api';
import { useWorkspace } from '../store';
import { Icon } from '../icons';
import type { Agent, AgentModels, ChatMessage, Run } from '../types';
import { Markdown } from './Markdown';
import { Composer, EFFORT_LABEL } from './Composer';
import { CopyButton, Empty, isAccountProblem, navigate, timeAgo } from './ui';
import { SyncBanner } from './Sync';
import { Avatar, Mascot } from './Brand';
import { activity, EMOTE, isStep, kindOf, phasesFor, workSentence } from './activity';
import type { OutputTab } from './Output';

const AGENT_NAME: Record<string, string> = { claude: 'Claude Code', codex: 'Codex' };

function toolLabel(message: ChatMessage, projectId: string | null): { verb: string; target: string } {
  const meta = message.metadata ?? {};
  const name = String(meta.toolName ?? meta.tool_name ?? '').trim();
  const file = meta.filePath ?? meta.file_path ?? meta.toolInput?.file_path ?? meta.toolInput?.path;
  const command = meta.command ?? meta.toolInput?.command;
  const verbs: Record<string, string> = { Read: 'Read', Write: 'Created', Edit: 'Edited', MultiEdit: 'Edited', Glob: 'Searched', Grep: 'Searched', Bash: 'Ran', LS: 'Listed', TodoWrite: 'Planned', WebFetch: 'Fetched', WebSearch: 'Searched the web', ExitPlanMode: 'Proposed a plan', apply_patch: 'Patched', exec_command: 'Ran' };
  const verb = verbs[name] ?? (name || 'Used a tool');
  let target = String(file ?? command ?? meta.toolInput?.pattern ?? message.content ?? '').replace(/^Using tool: /, '');
  // Show paths relative to the project instead of the dev machine's absolute paths
  if (projectId) {
    const marker = `/${projectId}/`;
    target = target.split(' ').map((part) => (part.includes(marker) ? part.slice(part.indexOf(marker) + marker.length) : part)).join(' ');
  }
  return { verb, target: target.length > 140 ? `${target.slice(0, 140)}…` : target };
}

const OFFERS_DETAIL = /(want|like) (me to (go|get) into |to (see|hear|get) |)(the |more |any )?(technical |full |more )?detail/i;
const LONG_REPLY = 1800;

/** One exchange: the owner's message, then everything the agent did and said until the next message */
interface Turn {
  id: string;
  user: ChatMessage | null;
  requestId: string | null;
  /** Tool steps and the agent's in-between notes, oldest first */
  work: ChatMessage[];
  /** The agent's last message in the turn: its answer */
  reply: ChatMessage | null;
  notes: ChatMessage[];
}

function buildTurns(messages: ChatMessage[]): Turn[] {
  const turns: Turn[] = [];
  let current: Turn | null = null;
  for (const message of messages) {
    if (message.role === 'user') {
      current = { id: message.id, user: message, requestId: message.requestId ?? null, work: [], reply: null, notes: [] };
      turns.push(current);
      continue;
    }
    if (!current) {
      current = { id: `lead-${message.id}`, user: null, requestId: message.requestId ?? null, work: [], reply: null, notes: [] };
      turns.push(current);
    }
    if (isStep(message)) current.work.push(message);
    else if (message.messageType === 'error' || message.role === 'system') {
      if (message.content?.trim()) current.notes.push(message);
    } else if (message.content?.trim()) {
      current.work.push(message);
      current.reply = message;
    }
  }
  // The agent's last message is its answer; everything before it, in order, is the work
  for (const turn of turns) if (turn.reply) turn.work = turn.work.filter((item) => item !== turn.reply);
  return turns;
}

function cleanPrompt(content: string): string {
  return content.split('\n\nAttached image file(s)')[0].split('\n\nSelected element in the live preview')[0];
}

function modelLabel(run: Run | undefined, models: Record<Agent, AgentModels | null>): string | null {
  if (!run) return null;
  if (run.modelName) return run.modelName;
  if (run.model) return models[run.agent]?.models.find((item) => item.id === run.model)?.name ?? run.model;
  return run.auto ? run.auto.modelName : 'Account default model';
}

function Work({ items, projectId, live }: { items: ChatMessage[]; projectId: string | null; live: boolean }) {
  const [open, setOpen] = useState(false);
  const steps = items.filter(isStep);
  if (items.length === 0) return live ? <p className="work-now"><Typing /></p> : null;
  const sentence = steps.length ? workSentence(steps) : `left ${items.length} earlier note${items.length === 1 ? '' : 's'}`;
  const label = live ? `So far: ${sentence}` : `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}`;
  return (
    <div className={`work${open ? ' open' : ''}${live ? ' live' : ''}`}>
      <button className="work-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span aria-hidden="true">{live ? <Typing /> : '🔧'}</span>
        <span>{open ? 'Hide the details' : label}</span>
        <Icon name="chevron" size={13} className="work-chev" />
      </button>
      {open && <WorkList items={items} projectId={projectId} />}
    </div>
  );
}

function WorkList({ items, projectId }: { items: ChatMessage[]; projectId: string | null }) {
  return (
    <ol className="work-list">
      {items.map((item) => {
        if (!isStep(item)) {
          return <li key={item.id} className="work-note"><Markdown text={item.content} /></li>;
        }
        const { verb, target } = toolLabel(item, projectId);
        const isError = Boolean(item.metadata?.is_error || item.metadata?.isError);
        return (
          <li key={item.id} className={isError ? 'err' : ''}>
            <span className="step-verb">{verb}</span>
            {target && <span className="step-target">{target}</span>}
          </li>
        );
      })}
    </ol>
  );
}

function Reply({ text, clamp }: { text: string; clamp: boolean }) {
  const [full, setFull] = useState(false);
  const long = clamp && text.length > LONG_REPLY;
  return (
    <>
      <div className={long && !full ? 'reply-clamp' : undefined}><Markdown text={text} /></div>
      {long && <button className="show-more" onClick={() => setFull(!full)}>{full ? 'Show less' : 'Show the whole reply'}</button>}
    </>
  );
}

function Typing() {
  return <span className="typing" aria-label="Working"><i /><i /><i /></span>;
}

export function Chat({ mobile, onToggleSidebar, onShowTab, prefill: incoming }: { mobile?: boolean; onToggleSidebar?: () => void; onShowTab: (tab: OutputTab) => void; prefill?: { text: string; mode: 'plan' | 'build'; nonce: number } | null }) {
  const { project, messages, run, runs, runStatusText, git, connected, hasMoreMessages, loadOlderMessages, stopRun, diagnostics, models, notify } = useWorkspace();
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const turns = useMemo(() => buildTurns(messages), [messages]);
  const [prefill, setPrefill] = useState<{ text: string; mode: 'plan' | 'build'; nonce: number } | null>(null);
  useEffect(() => { if (incoming) setPrefill(incoming); }, [incoming]);
  const runsById = useMemo(() => new Map(runs.map((item) => [item.id, item])), [runs]);

  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [turns, run]);

  // Keep the newest message in view when the keyboard or the composer changes the space
  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [project?.id]);

  async function quickSend(prompt: string, mode: 'plan' | 'build' = 'plan') {
    if (!project || run) return;
    stick.current = true;
    try {
      await post(`/api/v1/projects/${project.id}/runs`, { prompt, mode });
    } catch (error) {
      notify((error as Error).message, 'error');
    }
  }

  if (!project) {
    return (
      <div className="chat">
        <Empty icon="project" title="Pick a project">Choose a project, or add one: start something new or bring in a GitHub repository.</Empty>
      </div>
    );
  }

  const lastTurn = turns[turns.length - 1];
  const liveTurn = run && lastTurn?.requestId === run.id ? lastTurn : null;
  const liveSteps = liveTurn ? liveTurn.work.filter(isStep) : [];
  const lastStep = liveSteps[liveSteps.length - 1];
  const nowText = lastStep ? activity(lastStep) : runStatusText ? `💭 ${runStatusText}` : '💭 Getting started';
  const phases = run ? phasesFor(run, liveSteps, Boolean(liveTurn?.reply) || (liveTurn?.work.length ?? 0) > liveSteps.length) : [];
  const offersDetail = !run && lastTurn?.reply ? OFFERS_DETAIL.test(lastTurn.reply.content.slice(-400)) : false;
  const lastRun = lastTurn?.requestId ? runsById.get(lastTurn.requestId) : undefined;
  const planTurnId = !run && lastTurn?.reply && lastRun?.mode === 'plan' && /implementation plan/i.test(lastTurn.reply.content) ? lastTurn.id : null;

  return (
    <div className="chat">
      <header className="chat-head">
        {onToggleSidebar && <button className="icon-btn" onClick={onToggleSidebar} aria-label="Toggle sidebar" title="Toggle sidebar (Cmd+B)"><Icon name="sidebar" /></button>}
        <span className={`head-avatar${run ? ' live' : ''}`}><Avatar size={36} /></span>
        <div className="chat-title">
          <h1>{project.name}</h1>
          <div className="chat-sub">
            {!connected && <span className="agent-line"><i className="live-dot off" /> Reconnecting…</span>}
            {git && (git.mode === 'base' && git.base ? (
              <span className="branch-chip" title={`Get latest and Send work with ${git.base} on GitHub`}>
                <Icon name="github" size={12} />{git.base}
              </span>
            ) : (
              <span className="branch-chip" title="Working branch for a pull request">
                <Icon name="branch" size={12} />{git.branch}
              </span>
            ))}
            {git?.base && !run && (git.ahead > 0 || git.behind > 0) && (
              <span className="muted small nowrap">{[git.behind ? `${git.behind} new` : '', git.ahead ? `${git.ahead} to send` : ''].filter(Boolean).join(', ')}</span>
            )}
          </div>
        </div>
      </header>

      {run && (
        <div className={`agent-dock ${run.mode}`} role="status" aria-live="polite">
          <div className="rail-line" aria-hidden="true" />
          <Mascot mood={run.mode === 'plan' ? 'planning' : 'working'} size="sm" emote={EMOTE[kindOf(lastStep)]} />
          <div className="dock-main">
            <p className="dock-kicker">{run.kind === 'repair' ? `Repair ${run.repairAttempt}` : run.mode === 'plan' ? 'Planning' : 'Building'}, {run.modelName ?? AGENT_NAME[run.agent]}</p>
            <p className="dock-now">{nowText}</p>
            <ol className="phases" aria-label="Progress">
              {phases.map((phase) => <li key={phase.id} className={phase.state} title={phase.label}><span>{phase.label}</span></li>)}
            </ol>
          </div>
          <button className="btn stop round" onClick={stopRun} aria-label="Stop the agent"><Icon name="stop" size={14} /></button>
        </div>
      )}

      {!run && <SyncBanner />}

      <div
        className="messages"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        {hasMoreMessages && <button className="load-older" onClick={() => void loadOlderMessages()}>Load earlier messages</button>}
        {turns.length === 0 && (
          <div className="chat-intro">
            <Avatar size={52} />
            <p className="intro-title">What are we working on? 👋</p>
            <p className="muted">
              {project.repo ? project.repo.fullName : project.name}
              {project.profile ? `, ${project.profile.frameworks.join(', ') || project.profile.framework}` : ''}
              {project.profile?.supabase ? ', Supabase' : ''}
            </p>
            <div className="intro-modes">
              <p><strong>🧭 Plan</strong> reads the code and suggests what to change. Nothing gets touched.</p>
              <p><strong>🔨 Build</strong> makes the change, ready to preview, then Send puts it on GitHub.</p>
            </div>
            <div className="suggestions">
              {[
                { label: '🗺️ Give me a tour of this app', text: 'Give me a quick tour of this app: what it does, the main screens, and where the important code lives.', mode: 'plan' as const },
                { label: '🐞 Find bugs worth fixing', text: 'Look through the app for bugs or broken flows a user would notice, and list the ones most worth fixing first.', mode: 'plan' as const },
                { label: '✨ Suggest quick wins', text: 'Suggest a few quick improvements that would make this app nicer to use. Keep each one small.', mode: 'plan' as const },
              ].map((item) => (
                <button key={item.label} className="suggestion" onClick={() => setPrefill({ text: item.text, mode: item.mode, nonce: Date.now() })}>{item.label}</button>
              ))}
            </div>
          </div>
        )}
        {turns.map((turn) => {
          const owningRun = turn.requestId ? runsById.get(turn.requestId) : undefined;
          const live = Boolean(run && turn.requestId === run.id);
          const prompt = turn.user ? cleanPrompt(turn.user.content) : '';
          const showAgent = live || turn.reply || turn.work.length > 0;
          const agent = (owningRun?.agent ?? turn.reply?.cliSource ?? turn.user?.cliSource ?? 'claude') as Agent;
          const model = modelLabel(owningRun ?? (live ? run ?? undefined : undefined), models);
          const effort = owningRun?.effort ? EFFORT_LABEL[owningRun.effort] ?? owningRun.effort : null;
          const isPlan = turn.id === planTurnId;
          return (
            <div key={turn.id} className="turn">
              {turn.user && (
                <div className="msg me">
                  <div className="me-bubble">{prompt}</div>
                  <div className="msg-foot me">
                    {owningRun && <span className={`mode-tag ${owningRun.mode}`}>{owningRun.kind === 'repair' ? '🔧 Repair' : owningRun.mode === 'plan' ? '🧭 Plan' : '🔨 Build'}</span>}
                    <span className="foot-time">{timeAgo(turn.user.createdAt)}</span>
                    <CopyButton text={prompt} />
                  </div>
                </div>
              )}
              {showAgent && (
                <div className="msg ai">
                  <div className="ai-head">
                    <Avatar size={26} />
                    <span className="ai-name">{AGENT_NAME[agent] ?? 'Agent'}</span>
                    {model && <span className="model-chip" title={owningRun?.model ?? undefined}>{model.replace(/^Claude /, '')}{effort ? `, ${effort}` : ''}</span>}
                    {owningRun?.auto && <span className="auto-chip" title={owningRun.auto.signals.join(', ')}>✨ {owningRun.auto.reason}</span>}
                  </div>
                  {owningRun?.auto?.notes?.length ? <p className="auto-note">{owningRun.auto.notes.join(' ')}</p> : null}
                  <div className={`ai-bubble${isPlan ? ' plan' : ''}`}>
                    <Work items={turn.work} projectId={project.id} live={live} />
                    {turn.reply ? <Reply text={turn.reply.content} clamp={!isPlan && !live} /> : live ? null : <p className="muted small">The agent finished without a written reply.</p>}
                  </div>
                  {turn.reply && !live && (
                    <div className="msg-foot">
                      <CopyButton text={turn.reply.content} />
                      <span className="foot-time">{timeAgo(turn.reply.createdAt)}</span>
                    </div>
                  )}
                </div>
              )}
              {isPlan && (
                <div className="quick-replies">
                  <span className="quick-hint">{git?.mode === 'branch' ? `Builds on ${git?.branch ?? 'the working branch'}` : 'Builds it, ready to send'}</span>
                  <button className="quick-reply go" onClick={() => void quickSend('Implement the approved plan from your previous message. Follow it step by step and keep changes focused.', 'build')}>
                    🔨 Yes, build it <Icon name="chevron" size={14} />
                  </button>
                </div>
              )}
              {turn === lastTurn && offersDetail && !isPlan && (
                <div className="quick-replies">
                  <button className="quick-reply" onClick={() => void quickSend('Explain that more simply, in a few sentences.')}>💬 Simpler, please</button>
                  <button className="quick-reply go" onClick={() => void quickSend('Yes, give me the technical details.')}>🧰 Show me the details <Icon name="chevron" size={14} /></button>
                </div>
              )}
              {turn.notes.map((note) => {
                const isError = note.messageType === 'error';
                return (
                  <div key={note.id} className={`note${isError ? ' error' : ''}`}>
                    <span className="note-icon" aria-hidden="true">{isError ? '⚠️' : 'ℹ️'}</span>
                    <div className="note-body">
                      <Markdown text={note.content} />
                      {isError && (isAccountProblem(note.content) ? (
                        <button className="btn small primary" onClick={() => navigate('agents')}>
                          <Icon name="lock" size={14} /> Sign in
                        </button>
                      ) : (
                        <button className="btn small" onClick={() => setPrefill({ text: `Fix this error:\n\n${note.content.slice(0, 3000)}`, mode: 'build', nonce: Date.now() })}>
                          <Icon name="wrench" size={14} /> Fix with AI
                        </button>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          );
        })}
        {!run && runs[0] && (
          <RunSummary run={runs[0]} diagnostics={diagnostics} onShowTab={onShowTab} onRepair={(text) => setPrefill({ text, mode: 'build', nonce: Date.now() })} />
        )}
      </div>

      <Composer
        mobile={mobile}
        prefill={prefill}
        onSent={() => {
          stick.current = true;
        }}
      />
    </div>
  );
}

function RunSummary({ run, diagnostics, onShowTab, onRepair }: { run: Run; diagnostics: any; onShowTab: (tab: OutputTab) => void; onRepair: (text: string) => void }) {
  const tone = run.status === 'succeeded' ? 'ok' : run.status === 'stopped' ? 'muted' : 'bad';
  const emoji = run.status === 'succeeded' ? '✅' : run.status === 'stopped' ? '⏹️' : '⚠️';
  const checks = diagnostics && diagnostics.runId === run.id ? diagnostics : null;
  const what = run.mode === 'plan' ? 'Plan' : run.kind === 'repair' ? 'Repair' : 'Build';
  const changed = run.changedFiles.length;
  return (
    <div className={`run-summary ${tone}`}>
      <p className="summary-line">
        <span aria-hidden="true">{emoji}</span>
        <span>
          {what} {run.status === 'succeeded' ? 'finished' : run.status} {timeAgo(run.finishedAt)}
          {run.mode === 'plan' && run.planVerified ? '. No files were changed.' : ''}
          {run.mode === 'build' && changed > 0 ? `. ${changed} file${changed === 1 ? '' : 's'} changed.` : ''}
        </span>
      </p>
      {run.mode === 'build' && changed > 0 && (
        <div className="summary-actions">
          <button className="btn small" onClick={() => onShowTab('preview')}>👀 Open preview</button>
          <button className="btn small" onClick={() => onShowTab('changes')}>Review changes</button>
        </div>
      )}
      {checks && (
        <div className={`summary-checks ${checks.running ? '' : checks.ok ? 'ok' : 'bad'}`}>
          {checks.running ? 'Type check running…' : checks.ok ? 'Type check passed.' : `Type check found ${checks.errorCount} error${checks.errorCount === 1 ? '' : 's'}.`}
          {checks.ok === false && (
            <button className="btn small" onClick={() => onRepair(`Fix these type errors:\n${(checks.errors ?? []).slice(0, 20).map((e: any) => `${e.file}:${e.line} ${e.code} ${e.message}`).join('\n')}`)}>
              <Icon name="wrench" size={14} /> Fix with AI
            </button>
          )}
        </div>
      )}
      {run.errors.length > 0 && run.status !== 'succeeded' && <p className="summary-error">{run.errors[0]}</p>}
    </div>
  );
}
