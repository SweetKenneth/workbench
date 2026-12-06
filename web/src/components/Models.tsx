import { useEffect, useMemo, useRef, useState } from 'react';
import { navigate } from './ui';
import { post, put } from '../api';
import { useWorkspace } from '../store';
import { Icon } from '../icons';
import type { Agent, AutoPick, AutoStyle, FamilyState, Mode, PlanUsage, UsageWindow } from '../types';

export const EFFORT_LABEL: Record<string, string> = { none: 'None', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra' };

/* Model choice: Auto (picks per request), the Claude families with what each can do right now,
   older versions the account lists, Codex models, effort, and plan usage. */

const FAMILY_BLURB: Record<string, string> = {
  fable: 'Deepest reasoning, for planning big changes and getting unstuck',
  opus: 'Builds features and big changes',
  sonnet: 'Fast and capable, for everyday changes and questions',
  haiku: 'Quickest and lightest, for quick questions',
};

const STYLE_TEXT: Record<AutoStyle, { label: string; hint: string }> = {
  balanced: { label: 'Balanced', hint: 'Opus for real building, Sonnet for small things and questions, Fable for big plans when your plan has it.' },
  save: { label: 'Save usage', hint: 'Lighter models wherever they do the job, and an earlier step down near your limits.' },
  best: { label: 'Best quality', hint: 'Opus even for small things, higher effort on big ones. Uses your limits fastest.' },
};

/** "claude-opus-5" -> "Opus 5", "opus" -> "Opus", anything else as it is */
export function prettyModel(id: string): string {
  const match = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/.exec(id);
  if (match) return `${match[1].charAt(0).toUpperCase()}${match[1].slice(1)} ${match[2]}${match[3] ? `.${match[3]}` : ''}${match[4] ? ' (1M)' : ''}`;
  if (/^(fable|opus|sonnet|haiku)$/.test(id)) return `${id.charAt(0).toUpperCase()}${id.slice(1)}`;
  return id;
}

export function localTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const far = date.getTime() - Date.now() > 20 * 3600_000;
  return date.toLocaleString(undefined, { weekday: far ? 'short' : undefined, hour: 'numeric', minute: '2-digit' });
}

/** Why a family can't be picked right now, or null */
export function familyBlock(state: FamilyState, extraCredits: boolean): string | null {
  if (state.unavailable) return 'Not on your plan';
  if (state.limitedUntil && Date.parse(state.limitedUntil) > Date.now()) return `At its limit until ${localTime(state.limitedUntil)}`;
  if (state.utilization !== null && state.utilization >= 100) return 'At its limit';
  if (!state.listed) return 'Not offered on your account';
  if (state.needsCredits && !extraCredits) return 'Costs extra usage credits';
  return null;
}

function Bar({ value }: { value: number | null }) {
  if (value === null) return null;
  const tone = value >= 90 ? 'hot' : value >= 75 ? 'warm' : '';
  return (
    <span className={`usage-bar ${tone}`} aria-label={`${Math.round(value)}% used`}>
      <span style={{ width: `${Math.max(2, Math.min(100, value))}%` }} />
    </span>
  );
}

export function UsageMeter({ usage, compact }: { usage: PlanUsage | null | undefined; compact?: boolean }) {
  if (!usage) return null;
  if (!usage.available) {
    return compact ? null : <p className="muted small">{usage.error ? `Plan usage isn't available right now (${usage.error}).` : 'Plan usage shows here when Claude Code is signed in with a Claude subscription.'}</p>;
  }
  const rows: Array<{ label: string; window: UsageWindow | null }> = [
    { label: '5-hour', window: usage.fiveHour },
    { label: 'This week', window: usage.week },
    { label: 'Opus this week', window: usage.weekOpus },
    { label: 'Sonnet this week', window: usage.weekSonnet },
    ...usage.models.map((row) => ({ label: `${row.name} this week`, window: row as UsageWindow })),
  ].filter((row) => row.window && row.window.utilization !== null);
  if (!rows.length) return null;
  return (
    <div className={`usage-meter${compact ? ' compact' : ''}`}>
      {rows.map((row) => (
        <div className="usage-row" key={row.label}>
          <span className="usage-label">{row.label}</span>
          <Bar value={row.window!.utilization} />
          <span className="usage-value">{Math.round(row.window!.utilization ?? 0)}%</span>
          {!compact && row.window!.resetsAt && <span className="usage-reset">resets {localTime(row.window!.resetsAt)}</span>}
        </div>
      ))}
    </div>
  );
}

interface SheetProps {
  agent: Agent;
  model: string;
  effort: string;
  text: string;
  mode: Mode;
  images: number;
  selection: boolean;
  onAgent: (agent: Agent) => void;
  onModel: (model: string) => void;
  onEffort: (effort: string) => void;
}

/** "Sonnet 5.5, small change" while typing, so Auto never surprises */
export function useAutoPreview(projectId: string | null, enabled: boolean, text: string, mode: Mode, images: number, selection: boolean) {
  const [pick, setPick] = useState<AutoPick | null>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!projectId || !enabled) {
      setPick(null);
      return;
    }
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      post(`/api/v1/projects/${projectId}/auto/preview`, { prompt: text, mode, images, selection }).then(setPick).catch(() => setPick(null));
    }, text ? 450 : 0);
    return () => window.clearTimeout(timer.current);
  }, [projectId, enabled, text, mode, images, selection]);
  return pick;
}

export function ModelSheet({ agent, model, effort, text, mode, images, selection, onAgent, onModel, onEffort }: SheetProps) {
  const { projectId, models, auto, status } = useWorkspace();
  const isAuto = !model || model === 'auto';
  const preview = useAutoPreview(projectId, isAuto, text, mode, images, selection);
  const families = auto?.claude.families ?? [];
  const familyIds = new Set(families.map((family) => family.model));
  const detected = models[agent]?.models ?? [];
  const extra = agent === 'claude' ? detected.filter((item) => item.id !== 'default' && !familyIds.has(item.id) && !['fable', 'opus', 'sonnet', 'haiku'].includes(item.id)) : [];
  const chosen = detected.find((item) => item.id === model);
  const efforts = isAuto ? [] : chosen?.efforts?.length ? chosen.efforts : agent === 'claude' ? ['low', 'medium', 'high', 'xhigh', 'max'] : [];
  const codexIn = status?.agents?.codex?.signedIn;
  const agentStatus = status?.agents?.[agent] as { signedIn?: boolean; error?: string } | undefined;
  const signedOut = agentStatus?.signedIn === false;
  // The same model can be stored as "claude-sonnet-5-5" or listed as a family: match by name too
  const sameModel = (family: { model: string; family: string; name: string }) =>
    model === family.model || model === family.family || (Boolean(model) && prettyModel(model) === family.name.replace(/^Claude /, ''));

  return (
    <div className="model-sheet" role="group" aria-label="Agent and model">
      {signedOut && (
        <div className="sheet-alert" role="alert">
          <span>{agent === 'claude' ? 'Claude Code' : 'Codex'} is signed out{agentStatus?.error && /rejected/.test(agentStatus.error) ? ' (its sign-in was rejected)' : ''}. Runs won't start until you sign in again.</span>
          <button className="btn small primary" onClick={() => navigate('agents')}>Sign in</button>
        </div>
      )}
      <div className="segmented agent-switch" role="radiogroup" aria-label="Agent">
        {(['claude', 'codex'] as Agent[]).map((value) => (
          <button key={value} role="radio" aria-checked={agent === value} className={agent === value ? 'on' : ''} onClick={() => onAgent(value)} disabled={value === 'codex' && !codexIn && agent !== 'codex'}>
            {value === 'claude' ? 'Claude Code' : `Codex${codexIn ? '' : ' (signed out)'}`}
          </button>
        ))}
      </div>

      <button className={`model-option auto${isAuto ? ' on' : ''}`} role="radio" aria-checked={isAuto} onClick={() => onModel('')}>
        <span className="model-radio" aria-hidden="true" />
        <span className="model-main">
          <span className="model-name">✨ Auto</span>
          <span className="model-blurb">
            {preview
              ? <>For this {text.trim() ? 'message' : mode === 'plan' ? 'plan' : 'build'}: <strong>{preview.modelName}</strong>{preview.effort ? `, ${EFFORT_LABEL[preview.effort]?.toLowerCase() ?? preview.effort} effort` : ''} ({preview.reason}){preview.notes[0] ? `. ${preview.notes[0]}` : ''}</>
              : 'Picks the model and effort for each request, and steps down near your limits.'}
          </span>
        </span>
      </button>

      {agent === 'claude' && families.map((family) => {
        const blocked = familyBlock(family, auto?.extraCredits ?? false);
        const on = sameModel(family);
        return (
          <button key={family.family} className={`model-option${on ? ' on' : ''}${blocked ? ' blocked' : ''}`} role="radio" aria-checked={on} aria-disabled={Boolean(blocked)} onClick={() => !blocked && onModel(family.model)}>
            <span className="model-radio" aria-hidden="true" />
            <span className="model-main">
              <span className="model-name">{family.name.replace(/^Claude /, '')}{family.needsCredits && !blocked ? <span className="model-tag">extra credits</span> : null}</span>
              <span className="model-blurb">{blocked ?? FAMILY_BLURB[family.family]}</span>
            </span>
            {family.utilization !== null && !blocked && <span className="model-usage"><Bar value={family.utilization} /><span>{Math.round(family.utilization)}%</span></span>}
          </button>
        );
      })}

      {agent === 'claude' && !families.length && detected.filter((item) => item.id !== 'default').map((item) => (
        <button key={item.id} className={`model-option${model === item.id ? ' on' : ''}`} role="radio" aria-checked={model === item.id} onClick={() => onModel(item.id)}>
          <span className="model-radio" aria-hidden="true" />
          <span className="model-main"><span className="model-name">{item.name}</span>{item.description && <span className="model-blurb">{item.description}</span>}</span>
        </button>
      ))}

      {agent === 'codex' && detected.length === 0 && (
        <p className="small muted sheet-note">{codexIn ? "Codex hasn't listed its models yet, so it uses your account's default model." : 'Sign in to Codex to see its models.'}</p>
      )}

      {agent === 'codex' && detected.map((item) => (
        <button key={item.id} className={`model-option${model === item.id ? ' on' : ''}`} role="radio" aria-checked={model === item.id} onClick={() => onModel(item.id)}>
          <span className="model-radio" aria-hidden="true" />
          <span className="model-main"><span className="model-name">{item.name}</span>{item.description && <span className="model-blurb">{item.description}</span>}</span>
        </button>
      ))}

      {!isAuto && agent === 'claude' && !families.some(sameModel) && !detected.some((item) => item.id === model) && (
        <button className="model-option on" role="radio" aria-checked={true}>
          <span className="model-radio" aria-hidden="true" />
          <span className="model-main"><span className="model-name">{prettyModel(model)}</span><span className="model-blurb">Picked earlier for this project</span></span>
        </button>
      )}

      {extra.length > 0 && (
        <details className="model-more">
          <summary>Other versions ({extra.length})</summary>
          {extra.map((item) => (
            <button key={item.id} className={`model-option${model === item.id ? ' on' : ''}`} role="radio" aria-checked={model === item.id} onClick={() => onModel(item.id)}>
              <span className="model-radio" aria-hidden="true" />
              <span className="model-main"><span className="model-name">{item.name}</span>{item.description && <span className="model-blurb">{item.description}</span>}</span>
            </button>
          ))}
        </details>
      )}

      {efforts.length > 0 && (
        <div className="effort-row">
          <span className="muted small">Effort</span>
          <div className="segmented small effort-seg">
            <button className={!effort ? 'on' : ''} onClick={() => onEffort('')}>Default</button>
            {efforts.map((level) => <button key={level} className={effort === level ? 'on' : ''} onClick={() => onEffort(level)}>{EFFORT_LABEL[level] ?? level}</button>)}
          </div>
        </div>
      )}

      {agent === 'claude' && <UsageMeter usage={auto?.usage} compact />}
      <p className="muted small">Saved for this project. Each reply shows the model that wrote it{isAuto ? ' and why Auto picked it' : ''}.</p>
    </div>
  );
}

/** Settings > Agents: how Auto behaves, plan usage, and a fresh look at what the account offers */
export function AutoSettingsCard() {
  const { auto, setAuto, refreshAuto, notify } = useWorkspace();
  const [busy, setBusy] = useState(false);
  const save = async (body: Record<string, unknown>) => {
    try {
      setAuto(await put('/api/v1/settings/auto', body));
    } catch (error) {
      notify((error as Error).message, 'error');
    }
  };
  const families = auto?.claude.families ?? [];
  const summary = useMemo(() => families.map((family) => ({ family, blocked: familyBlock(family, auto?.extraCredits ?? false) })), [families, auto?.extraCredits]);
  return (
    <section className="setting-card auto-card">
      <div className="setting-head"><strong>✨ Auto model choice</strong></div>
      <p className="muted small">When a project's model is set to Auto, each request gets the model and effort that fit it. Pick how Auto leans:</p>
      <div className="segmented" role="radiogroup" aria-label="Auto style">
        {(Object.keys(STYLE_TEXT) as AutoStyle[]).map((style) => (
          <button key={style} role="radio" aria-checked={auto?.style === style} className={auto?.style === style ? 'on' : ''} onClick={() => void save({ style })}>{STYLE_TEXT[style].label}</button>
        ))}
      </div>
      {auto && <p className="small">{STYLE_TEXT[auto.style].hint}</p>}
      <label className="check-row">
        <input type="checkbox" checked={auto?.extraCredits ?? false} onChange={(e) => void save({ extraCredits: e.target.checked })} />
        <span>Let Auto use models that cost extra usage credits</span>
      </label>
      <label className="check-row">
        <input type="checkbox" checked={auto?.codexFallback ?? false} onChange={(e) => void save({ codexFallback: e.target.checked })} />
        <span>When every Claude model is at its limit, use Codex (if it's signed in)</span>
      </label>
      <div className="family-list">
        {summary.map(({ family, blocked }) => (
          <div key={family.family} className={`family-row${blocked ? ' blocked' : ''}`}>
            <span className="model-name">{family.name.replace(/^Claude /, '')}</span>
            <span className="model-blurb">{blocked ?? (family.listed ? 'Available' : 'Assumed available')}</span>
            {family.utilization !== null && <span className="model-usage"><Bar value={family.utilization} /><span>{Math.round(family.utilization)}%</span></span>}
          </div>
        ))}
      </div>
      <UsageMeter usage={auto?.usage} />
      <div className="row-actions">
        <button className="btn small" disabled={busy} onClick={async () => { setBusy(true); await refreshAuto(true); setBusy(false); notify('Checked your models and usage again', 'success'); }}>
          <Icon name="refresh" size={14} /> {busy ? 'Checking…' : 'Check again'}
        </button>
      </div>
      <p className="muted small">Reading usage and models doesn't spend any of your usage. Limits and refusals that runs run into are remembered until they reset.</p>
    </section>
  );
}
