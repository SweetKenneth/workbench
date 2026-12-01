// What the agent is doing, in plain words. Everything here is derived from the steps the
// engine has actually reported for the run; nothing is estimated or simulated.
import type { ChatMessage, Run } from '../types';

export const isStep = (message: ChatMessage) => message.role === 'tool' || message.messageType === 'tool_use' || message.messageType === 'tool_result';
export const toolName = (message: ChatMessage) => String(message.metadata?.toolName ?? message.metadata?.tool_name ?? '').trim();

const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS']);
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'apply_patch']);
const RUN_TOOLS = new Set(['Bash', 'exec_command']);
const WEB_TOOLS = new Set(['WebFetch', 'WebSearch']);
const PLAN_TOOLS = new Set(['TodoWrite', 'ExitPlanMode']);
const CHECK_COMMAND = /\b(test|tsc|lint|check|build|vitest|jest|eslint|typecheck)\b/;

export type Kind = 'read' | 'plan' | 'write' | 'check' | 'run' | 'web' | 'think';

export function kindOf(step: ChatMessage | undefined): Kind {
  if (!step) return 'think';
  const name = toolName(step);
  if (READ_TOOLS.has(name)) return 'read';
  if (WRITE_TOOLS.has(name)) return 'write';
  if (PLAN_TOOLS.has(name)) return 'plan';
  if (WEB_TOOLS.has(name)) return 'web';
  if (RUN_TOOLS.has(name)) {
    const command = String(step.metadata?.toolInput?.command ?? step.metadata?.command ?? '');
    return CHECK_COMMAND.test(command) ? 'check' : 'run';
  }
  return 'think';
}

export const EMOTE: Record<Kind, string> = { read: '📖', plan: '🗒️', write: '✏️', check: '🧪', run: '⚙️', web: '🌐', think: '💭' };
const DOING: Record<Kind, string> = {
  read: 'Reading the code',
  plan: 'Planning the steps',
  write: 'Making changes',
  check: 'Running checks',
  run: 'Running a command',
  web: 'Looking something up',
  think: 'Thinking it through',
};

/** "✏️ Making changes" */
export function activity(step: ChatMessage | undefined): string {
  const kind = kindOf(step);
  return `${EMOTE[kind]} ${DOING[kind]}`;
}

function plural(count: number, one: string, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
}

function targetOf(step: ChatMessage): string {
  const meta = step.metadata ?? {};
  return String(meta.filePath ?? meta.file_path ?? meta.toolInput?.file_path ?? meta.toolInput?.path ?? meta.toolInput?.command ?? step.id);
}

/** "read 6 files, changed 2 and ran 3 commands" */
export function workSentence(steps: ChatMessage[]): string {
  const read = new Set<string>();
  const changed = new Set<string>();
  let searches = 0;
  let commands = 0;
  let lookups = 0;
  for (const step of steps) {
    const name = toolName(step);
    if (name === 'Read') read.add(targetOf(step));
    else if (READ_TOOLS.has(name)) searches += 1;
    else if (WRITE_TOOLS.has(name)) changed.add(targetOf(step));
    else if (RUN_TOOLS.has(name)) commands += 1;
    else if (WEB_TOOLS.has(name)) lookups += 1;
  }
  const parts = [
    read.size ? `read ${plural(read.size, 'file')}` : '',
    searches && !read.size ? `searched the code ${plural(searches, 'time')}` : '',
    changed.size ? `changed ${plural(changed.size, 'file')}` : '',
    commands ? `ran ${plural(commands, 'command')}` : '',
    lookups ? `looked up ${plural(lookups, 'page')}` : '',
  ].filter(Boolean);
  if (parts.length === 0) return `took ${plural(steps.length, 'step')}`;
  if (parts.length === 1) return parts[0];
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

export interface Phase {
  id: string;
  label: string;
  state: 'done' | 'now' | 'next';
}

/**
 * The stages of a run and how far it has got, from the kinds of steps seen so far.
 * Plan runs: read, think, write up. Build runs: read, plan, change, check.
 */
export function phasesFor(run: Pick<Run, 'mode'>, steps: ChatMessage[], hasNotes: boolean): Phase[] {
  const kinds = new Set(steps.map(kindOf));
  const defs = run.mode === 'plan'
    ? [
        { id: 'read', label: 'Reading the project', reached: kinds.has('read') || steps.length > 0 },
        { id: 'think', label: 'Thinking it through', reached: hasNotes || kinds.has('plan') || steps.length > 2 },
        { id: 'write', label: 'Writing up the plan', reached: kinds.has('plan') },
      ]
    : [
        { id: 'read', label: 'Reading the project', reached: steps.length > 0 },
        { id: 'plan', label: 'Planning changes', reached: kinds.has('plan') || kinds.has('write') || hasNotes },
        { id: 'write', label: 'Writing code', reached: kinds.has('write') },
        { id: 'check', label: 'Running checks', reached: kinds.has('check') },
      ];
  let current = -1;
  defs.forEach((def, index) => { if (def.reached) current = index; });
  if (current < 0) current = 0;
  return defs.map((def, index) => ({ id: def.id, label: def.label, state: index < current ? 'done' : index === current ? 'now' : 'next' }));
}

/** Steps and notes for a run, from the chat messages (agent replies may lack the request id) */
export function runMessages(messages: ChatMessage[], runId: string): { steps: ChatMessage[]; notes: ChatMessage[] } {
  const steps: ChatMessage[] = [];
  const notes: ChatMessage[] = [];
  let inside = false;
  for (const message of messages) {
    if (message.role === 'user') {
      inside = message.requestId === runId;
      continue;
    }
    if (!inside && message.requestId !== runId) continue;
    if (isStep(message)) steps.push(message);
    else if (message.role === 'assistant' && message.content?.trim()) notes.push(message);
  }
  return { steps, notes };
}
