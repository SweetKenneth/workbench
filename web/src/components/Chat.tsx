import { useEffect, useMemo, useRef, useState } from 'react';
import { useWorkspace } from '../store';
import { Icon } from '../icons';
import type { ChatMessage, Run } from '../types';
import { Markdown } from './Markdown';
import { Composer } from './Composer';
import { Empty, timeAgo } from './ui';
import type { OutputTab } from './Output';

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

function Steps({ steps, projectId }: { steps: ChatMessage[]; projectId: string | null }) {
  const [open, setOpen] = useState(false);
  const shown = open ? steps : steps.slice(-4);
  return (
    <div className="steps">
      {steps.length > 4 && (
        <button className="steps-more" onClick={() => setOpen(!open)}>{open ? 'Show fewer steps' : `Show all ${steps.length} steps`}</button>
      )}
      <ol>
        {shown.map((step) => {
          const { verb, target } = toolLabel(step, projectId);
          const isError = Boolean(step.metadata?.is_error || step.metadata?.isError);
          return (
            <li key={step.id} className={isError ? 'err' : ''}>
              <span className="step-verb">{verb}</span>
              {target && <span className="step-target">{target}</span>}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

type Item = { kind: 'message'; message: ChatMessage } | { kind: 'steps'; id: string; steps: ChatMessage[] };

function groupMessages(messages: ChatMessage[]): Item[] {
  const items: Item[] = [];
  let request: string | null = null;
  for (const raw of messages) {
    // Agent replies are stored without the request id; they belong to the prompt before them
    if (raw.role === 'user' && raw.requestId) request = raw.requestId;
    const message = raw.requestId || !request ? raw : { ...raw, requestId: request };
    const isStep = message.role === 'tool' || message.messageType === 'tool_use' || message.messageType === 'tool_result';
    if (isStep) {
      const last = items[items.length - 1];
      if (last?.kind === 'steps') last.steps.push(message);
      else items.push({ kind: 'steps', id: `steps-${message.id}`, steps: [message] });
    } else if (message.content?.trim()) {
      items.push({ kind: 'message', message });
    }
  }
  return items;
}

function extractPlan(message: ChatMessage): boolean {
  return /implementation plan/i.test(message.content);
}

export function Chat({ mobile, onToggleSidebar, onShowTab, prefill: incoming }: { mobile?: boolean; onToggleSidebar?: () => void; onShowTab: (tab: OutputTab) => void; prefill?: { text: string; mode: 'plan' | 'build'; nonce: number } | null }) {
  const { project, messages, run, runs, runStatusText, git, connected, hasMoreMessages, loadOlderMessages, stopRun, diagnostics } = useWorkspace();
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const items = useMemo(() => groupMessages(messages), [messages]);
  const [prefill, setPrefill] = useState<{ text: string; mode: 'plan' | 'build'; nonce: number } | null>(null);
  useEffect(() => { if (incoming) setPrefill(incoming); }, [incoming]);
  const runsById = useMemo(() => new Map(runs.map((item) => [item.id, item])), [runs]);

  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [items, run]);

  if (!project) {
    return (
      <div className="chat">
        <Empty icon="project" title="Pick a project">Choose a project on the left, or import one of your GitHub repositories.</Empty>
      </div>
    );
  }

  const lastAssistant = [...items].reverse().find((item) => item.kind === 'message' && item.message.role === 'assistant');
  const lastPlan = lastAssistant?.kind === 'message' && lastAssistant.message.requestId && runsById.get(lastAssistant.message.requestId)?.mode === 'plan' ? lastAssistant.message : null;

  return (
    <div className="chat">
      <header className="chat-head">
        {onToggleSidebar && <button className="icon-btn" onClick={onToggleSidebar} aria-label="Toggle sidebar" title="Toggle sidebar (Cmd+B)"><Icon name="sidebar" /></button>}
        <div className="chat-title">
          <h1>{project.name}</h1>
          <div className="chat-sub">
            {git ? (
              <span className={`branch-chip${git.isProtected ? ' protected' : ''}`} title={git.isProtected ? 'Protected branch: builds are blocked here' : 'Working branch'}>
                <Icon name="branch" size={13} />{git.branch}
              </span>
            ) : null}
            {git && git.base && <span className="muted small">{git.ahead} ahead of {git.base}{git.uncommitted.length ? `, ${git.uncommitted.length} uncommitted` : ''}</span>}
            {!connected && <span className="muted small">reconnecting…</span>}
          </div>
        </div>
      </header>

      {run && (
        <div className={`run-rail ${run.mode}`} role="status">
          <div className="rail-line" aria-hidden="true" />
          <div className="rail-body">
            <span className="rail-mode">{run.kind === 'repair' ? `Repair ${run.repairAttempt}` : run.mode === 'plan' ? 'Planning' : 'Building'}</span>
            <span className="rail-text">{runStatusText || `${run.agent === 'claude' ? 'Claude Code' : 'Codex'} is working`}</span>
            <button className="btn stop" onClick={stopRun}><Icon name="stop" size={14} /> Stop</button>
          </div>
        </div>
      )}

      <div
        className="messages"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        {hasMoreMessages && <button className="load-older" onClick={() => void loadOlderMessages()}>Load earlier messages</button>}
        {items.length === 0 && (
          <div className="chat-intro">
            <p className="intro-title">{project.repo ? project.repo.fullName : project.name}</p>
            <p className="muted">
              {project.profile ? `${project.profile.frameworks.join(', ') || project.profile.framework}, ${project.profile.packageManager}` : 'Local project'}
              {project.profile?.supabase ? ', Supabase' : ''}
            </p>
            <p className="muted small">Start in <strong>Plan</strong> to have the agent read the code and propose changes without touching files. Switch to <strong>Build</strong> to make them on your working branch.</p>
          </div>
        )}
        {items.map((item) => {
          if (item.kind === 'steps') return <Steps key={item.id} steps={item.steps} projectId={project.id} />;
          const message = item.message;
          const owningRun = message.requestId ? runsById.get(message.requestId) : undefined;
          if (message.role === 'user') {
            return (
              <div key={message.id} className="msg user">
                {owningRun && <span className={`mode-tag ${owningRun.mode}`}>{owningRun.mode === 'plan' ? 'Plan' : 'Build'}</span>}
                <div className="bubble">{message.content.split('\n\nAttached image file(s)')[0].split('\n\nSelected element in the live preview')[0]}</div>
              </div>
            );
          }
          if (message.messageType === 'error' || message.role === 'system') {
            const isError = message.messageType === 'error';
            return (
              <div key={message.id} className={`msg system ${isError ? 'error' : ''}`}>
                {isError && <Icon name="alert" size={16} />}
                <div>
                  <Markdown text={message.content} />
                  {isError && (
                    <button className="btn small" onClick={() => setPrefill({ text: `Fix this error:\n\n${message.content.slice(0, 3000)}`, mode: 'build', nonce: Date.now() })}>
                      <Icon name="wrench" size={14} /> Fix with AI
                    </button>
                  )}
                </div>
              </div>
            );
          }
          const isPlan = owningRun?.mode === 'plan' && message.id === lastPlan?.id && extractPlan(message);
          return (
            <div key={message.id} className={`msg assistant${isPlan ? ' plan' : ''}`}>
              <Markdown text={message.content} />
              {isPlan && !run && (
                <div className="plan-actions">
                  <button className="btn primary" onClick={() => setPrefill({ text: `Implement the approved plan from your previous message. Follow it step by step and keep changes focused.`, mode: 'build', nonce: Date.now() })}>
                    Approve plan and build
                  </button>
                  <span className="muted small">Builds on {git?.branch ?? 'the working branch'}</span>
                </div>
              )}
            </div>
          );
        })}
        {runs.slice(0, 1).map((last) => (!run && last && (
          <RunSummary key={last.id} run={last} diagnostics={diagnostics} onShowTab={onShowTab} onRepair={(text) => setPrefill({ text, mode: 'build', nonce: Date.now() })} />
        )))}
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
  const checks = diagnostics && diagnostics.runId === run.id ? diagnostics : null;
  return (
    <div className={`run-summary ${tone}`}>
      <div className="summary-line">
        <Icon name={run.status === 'succeeded' ? 'check' : 'alert'} size={15} />
        <span>
          {run.mode === 'plan' ? 'Plan' : run.kind === 'repair' ? 'Repair' : 'Build'} {run.status === 'succeeded' ? 'finished' : run.status} {timeAgo(run.finishedAt)}
          {run.mode === 'plan' && run.planVerified ? '. No files were changed.' : ''}
          {run.mode === 'build' && run.changedFiles.length > 0 ? `. ${run.changedFiles.length} file${run.changedFiles.length === 1 ? '' : 's'} changed${run.checkpoint ? `, checkpoint ${run.checkpoint.slice(0, 7)}` : ''}.` : ''}
        </span>
      </div>
      {run.mode === 'build' && run.changedFiles.length > 0 && (
        <div className="summary-actions">
          <button className="btn small" onClick={() => onShowTab('changes')}>Review changes</button>
          <button className="btn small" onClick={() => onShowTab('preview')}>Open preview</button>
        </div>
      )}
      {checks && (
        <div className={`summary-checks ${checks.running ? '' : checks.ok ? 'ok' : 'bad'}`}>
          {checks.running ? 'Type check running…' : checks.ok ? 'Type check passed.' : `Type check found ${checks.errorCount} error(s).`}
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
