/**
 * Auto model choice. Deterministic on purpose: the same request, the same models and the same
 * usage always give the same pick, and every pick says why in plain words.
 *
 * The shape follows how Lovable splits the work (reason with the strongest model, build with
 * the efficient one, send stuck or very large work to the strongest): Plan runs that design a
 * big change get the reasoning model, everyday builds get Opus or Sonnet by size, questions and
 * small tweaks get the light models, and anything near a plan limit steps down so the owner's
 * usage lasts.
 */

import type { Agent, RunMode } from './runs.js';
import { ownerTime } from './settings.js';

export type Family = 'fable' | 'opus' | 'sonnet' | 'haiku';
export type AutoStyle = 'balanced' | 'save' | 'best';
export const AUTO_STYLES: AutoStyle[] = ['balanced', 'save', 'best'];
export const FAMILIES: Family[] = ['fable', 'opus', 'sonnet', 'haiku'];

const FAMILY_NAME: Record<Family, string> = { fable: 'Fable', opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku' };

/** One Claude model family as the account offers it right now */
export interface FamilyState {
  family: Family;
  /** The id to send (the family alias, so the engine runs the newest version) */
  model: string;
  name: string;
  /** Listed by the signed-in account (false when the list could not be read and this is assumed) */
  listed: boolean;
  /** Billed to extra usage credits rather than the plan */
  needsCredits: boolean;
  /** Refused by the account or provider (not on the plan, unknown id) */
  unavailable: string | null;
  /** At a plan limit until this time */
  limitedUntil: string | null;
  limitReason: string | null;
  /** Highest usage of any window that applies to this family, 0 to 100, or null */
  utilization: number | null;
}

export interface AutoContext {
  style: AutoStyle;
  allowExtraCredits: boolean;
  claude: { signedIn: boolean; families: Record<Family, FamilyState> };
  codex: { signedIn: boolean; model: string | null; name: string | null; efforts: string[]; limitedUntil: string | null };
  /** The owner chose this agent for the project; Auto only leaves it when it is out of usage */
  preferredAgent: Agent;
  /** Use Codex when every Claude model is at its limit */
  codexFallback: boolean;
}

export interface AutoRequest {
  mode: RunMode;
  prompt: string;
  images: number;
  selection: boolean;
  kind: 'user' | 'repair';
  repairAttempt: number;
  /** Build runs in this project that failed in the last two hours */
  recentFailures: number;
}

export type Tier = 'question' | 'small' | 'standard' | 'big' | 'stuck' | 'repair';

export interface AutoPick {
  agent: Agent;
  model: string;
  modelName: string;
  effort: string | null;
  tier: Tier;
  /** Short reason shown beside the reply, e.g. "small change" */
  reason: string;
  /** Anything that moved the pick, in plain words */
  notes: string[];
  signals: string[];
  score: number;
}

/* ------------------------------------------------------------------ the request */

const HEAVY = [
  /\brefactor/i, /\barchitect/i, /\bmigrat/i, /\bschema\b/i, /\bdatabase\b/i, /\bsupabase\b/i, /\brls\b|row level security/i,
  /\bauth(entication)?\b|\blog ?in\b|\bsign ?up\b|\bpasswords?\b/i, /\bpayments?\b|\bstripe\b|\bcheckout\b|\bsubscriptions?\b/i,
  /\bsecurity\b|\bvulnerab/i, /\bperformance\b|\boptimi[sz]e\b|\bslow\b/i, /\brewrite\b|\bredesign\b|\boverhaul\b|\brebuild\b/i,
  /\bentire\b|\bwhole (app|site|project|codebase)\b|\bevery (page|screen|component)\b|\ball (the )?(pages|screens|components)\b/i,
  /\bintegrat/i, /\brealtime\b|\bwebsockets?\b/i, /\bedge functions?\b|\bapi routes?\b|\bbackend\b|\bwebhooks?\b/i,
  /\btests?\b|\btest suite\b/i, /\bupgrade\b|\bdependenc/i, /\bstate management\b|\bcaching\b/i, /\bi18n\b|\btranslat/i,
  /\bmulti[- ]?step\b|\bwizard\b|\bdashboard\b|\badmin panel\b/i,
];
const LIGHT = [
  /\btypos?\b|\bspelling\b/i, /\bcolou?rs?\b/i, /\bfont\b|\bfont size\b/i, /\bspacing\b|\bpadding\b|\bmargins?\b|\bgaps?\b/i,
  /\brename\b|\bwording\b|\btext\b|\bcopy\b|\blabel\b|\btitle\b|\bheading\b/i, /\bicons?\b/i, /\bsmall\b|\bquick\b|\btiny\b|\bminor\b|\btweak\b|\bnudge\b/i,
  /\balign\b|\bcenter\b|\bcentre\b/i, /\bbold\b|\bitalic\b|\bunderline\b/i,
];
const STUCK = [/\bstill\b.*\b(not|isn'?t|doesn'?t|broken|wrong|fail)/i, /\bsame (error|problem|issue|bug)\b/i, /\bagain\b.*\b(broken|fail|error)/i, /\bnothing (changed|works)\b/i, /\bkeeps? (failing|breaking|crashing)\b/i, /\bstuck\b/i];
const QUESTION_START = /^(what|how|why|where|when|which|who|is|are|does|do|can|could|should|would|explain|tell me|show me|walk me|describe|summari[sz]e|list)\b/i;
const CHANGE_WORDS = /\b(add|build|make|create|change|fix|update|remove|delete|implement|replace|move|turn|convert|set up|hook up|wire|connect|style|redesign|refactor)\b/i;

export function assessRequest(request: AutoRequest): { score: number; signals: string[]; question: boolean; stuck: boolean } {
  const text = request.prompt.trim();
  const words = text.split(/\s+/).filter(Boolean).length;
  const signals: string[] = [];
  let score = words < 15 ? 0 : words < 40 ? 1 : words < 120 ? 2 : 3;
  if (score >= 2) signals.push(`${words} words`);

  const heavy = HEAVY.filter((pattern) => pattern.test(text)).length;
  if (heavy) {
    // The first sensitive area counts double, each one after it adds one
    score += Math.min(6, heavy + 1);
    signals.push(heavy === 1 ? 'touches a sensitive area' : `${heavy} sensitive areas`);
  }
  const light = LIGHT.filter((pattern) => pattern.test(text)).length;
  if (light && !heavy) {
    score -= 1;
    signals.push('small visual or text change');
  }
  const items = text.split('\n').filter((line) => /^\s*([-*•]|\d+[.)])\s+/.test(line)).length;
  const asks = items >= 2 ? items : (text.match(/\b(and also|also|then|plus)\b/gi) ?? []).length + 1;
  if (asks >= 3) {
    score += 2;
    signals.push(`${asks} things asked`);
  }
  if (request.images > 0) {
    score += 1;
    signals.push('design from a picture');
  }
  if (request.selection) {
    score -= 1;
    signals.push('one element picked');
  }
  const stuckWords = STUCK.some((pattern) => pattern.test(text));
  const stuck = request.recentFailures >= 2 || (stuckWords && request.recentFailures >= 1) || (stuckWords && request.mode === 'build' && score >= 2);
  if (stuck) signals.push(request.recentFailures ? `${request.recentFailures} recent runs failed` : 'sounds stuck');
  const question = request.mode === 'plan' && (/\?\s*$/.test(text) || QUESTION_START.test(text)) && !(CHANGE_WORDS.test(text) && words > 12);
  return { score: Math.max(0, Math.min(10, score)), signals, question, stuck };
}

/* --------------------------------------------------------------------- the pick */

interface Want {
  family: Family;
  effort: string;
  tier: Tier;
  reason: string;
}

function want(request: AutoRequest, style: AutoStyle, assessed: ReturnType<typeof assessRequest>): Want {
  const { score, question, stuck } = assessed;
  if (request.kind === 'repair') {
    return request.repairAttempt >= 2
      ? { family: 'opus', effort: 'high', tier: 'repair', reason: 'second try at the type errors' }
      : { family: 'sonnet', effort: 'medium', tier: 'repair', reason: 'fixing type errors' };
  }
  if (stuck) {
    if (style === 'save') return { family: 'opus', effort: 'high', tier: 'stuck', reason: 'stuck, so a stronger model' };
    return { family: 'fable', effort: 'high', tier: 'stuck', reason: 'stuck, so the strongest model' };
  }
  if (request.mode === 'plan') {
    if (question && score <= 3) {
      if (style === 'save') return { family: 'haiku', effort: 'low', tier: 'question', reason: 'quick question' };
      if (style === 'best') return { family: 'opus', effort: 'medium', tier: 'question', reason: 'question' };
      return { family: 'sonnet', effort: 'low', tier: 'question', reason: 'quick question' };
    }
    if (score <= 2) {
      if (style === 'best') return { family: 'opus', effort: 'medium', tier: 'small', reason: 'planning a small change' };
      return { family: 'sonnet', effort: 'medium', tier: 'small', reason: 'planning a small change' };
    }
    if (score <= 5) {
      if (style === 'save') return { family: 'sonnet', effort: 'high', tier: 'standard', reason: 'planning a change' };
      if (style === 'best') return { family: 'opus', effort: 'high', tier: 'standard', reason: 'planning a change' };
      return { family: 'opus', effort: 'medium', tier: 'standard', reason: 'planning a change' };
    }
    if (style === 'save') return { family: 'opus', effort: 'medium', tier: 'big', reason: 'planning a big change' };
    return { family: 'fable', effort: 'high', tier: 'big', reason: 'planning a big change' };
  }
  if (score <= 2) {
    if (style === 'best') return { family: 'opus', effort: 'medium', tier: 'small', reason: 'small change' };
    return { family: 'sonnet', effort: 'medium', tier: 'small', reason: 'small change' };
  }
  if (score <= 5) {
    if (style === 'save') return { family: 'sonnet', effort: 'high', tier: 'standard', reason: 'everyday change' };
    if (style === 'best') return { family: 'opus', effort: 'high', tier: 'standard', reason: 'everyday change' };
    return { family: 'opus', effort: 'medium', tier: 'standard', reason: 'everyday change' };
  }
  if (style === 'save') return { family: 'opus', effort: 'medium', tier: 'big', reason: 'big change' };
  if (style === 'best') return { family: 'opus', effort: 'xhigh', tier: 'big', reason: 'big change' };
  return { family: 'opus', effort: 'high', tier: 'big', reason: 'big change' };
}

/** Closest replacements, best first, when a family can't be used */
const FALLBACK: Record<Family, Family[]> = {
  fable: ['opus', 'sonnet', 'haiku'],
  opus: ['sonnet', 'haiku'],
  sonnet: ['opus', 'haiku'],
  haiku: ['sonnet', 'opus'],
};
/** One step lighter, used to make usage last when a family is close to its limit */
const LIGHTER: Partial<Record<Family, Family>> = { fable: 'opus', opus: 'sonnet' };

type Block = 'unavailable' | 'limited' | 'credits' | 'unlisted';

function blocked(state: FamilyState, context: AutoContext, now: number): Block | null {
  if (state.unavailable) return 'unavailable';
  if (state.limitedUntil && Date.parse(state.limitedUntil) > now) return 'limited';
  if (state.utilization !== null && state.utilization >= 100) return 'limited';
  if (state.needsCredits && !context.allowExtraCredits) return 'credits';
  if (!state.listed && state.family === 'fable') return 'unlisted';
  return null;
}

function blockedSentence(state: FamilyState, why: Block): string {
  const name = FAMILY_NAME[state.family];
  if (why === 'unavailable') return `${name} isn't available on this plan`;
  if (why === 'credits') return `${name} costs extra usage credits`;
  if (why === 'unlisted') return `${name} isn't offered on this account`;
  return `${name} is at its limit${until(state.limitedUntil)}`;
}

const until = (iso: string | null) => (iso && ownerTime(iso) ? ` until ${ownerTime(iso)}` : '');

const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
function codexEffort(tier: Tier, efforts: string[]): string | null {
  if (!efforts.length) return null;
  const target = tier === 'question' || tier === 'small' ? 'low' : tier === 'standard' || tier === 'repair' ? 'medium' : tier === 'big' ? 'high' : 'xhigh';
  if (efforts.includes(target)) return target;
  const index = EFFORT_ORDER.indexOf(target);
  return efforts.slice().sort((a, b) => Math.abs(EFFORT_ORDER.indexOf(a) - index) - Math.abs(EFFORT_ORDER.indexOf(b) - index))[0] ?? null;
}

export function pickModel(request: AutoRequest, context: AutoContext, now = Date.now()): AutoPick {
  const assessed = assessRequest(request);
  const wanted = want(request, context.style, assessed);
  const notes: string[] = [];
  const base = { tier: wanted.tier, reason: wanted.reason, signals: assessed.signals, score: assessed.score };

  const codexPick = (why: string | null): AutoPick => {
    if (why) notes.push(why);
    return { ...base, agent: 'codex', model: context.codex.model ?? 'default', modelName: context.codex.name ?? 'Codex', effort: codexEffort(wanted.tier, context.codex.efforts), notes };
  };
  if (context.preferredAgent === 'codex') {
    if (context.codex.signedIn || !context.claude.signedIn) return codexPick(null);
    notes.push('Codex is not signed in, so Claude took this one');
  }

  const families = context.claude.families;
  let family = wanted.family;
  let effort = wanted.effort;

  // Near a limit: step one family lighter for anything that isn't big or stuck, so the week lasts
  const tight = context.style === 'save' ? 75 : 90;
  const lighter = LIGHTER[family];
  const usage = families[family].utilization;
  if (lighter && usage !== null && usage >= tight && usage < 100 && (wanted.tier !== 'big' && wanted.tier !== 'stuck' || context.style === 'save')) {
    if (!blocked(families[lighter], context, now)) {
      notes.push(`${FAMILY_NAME[family]} is at ${Math.round(usage)}% of its limit, so ${FAMILY_NAME[lighter]} took this one`);
      family = lighter;
      if (effort === 'medium') effort = 'high';
    }
  }

  const reason = blocked(families[family], context, now);
  if (reason) {
    const replacement = FALLBACK[family].find((candidate) => !blocked(families[candidate], context, now));
    const explain = blockedSentence(families[family], reason);
    if (replacement) {
      // The reasoning model isn't on this plan: that's normal, so say nothing about it
      if (!(family === 'fable' && reason === 'unlisted')) notes.push(`${explain}, so ${FAMILY_NAME[replacement]} took this one`);
      if (family === 'fable' && replacement === 'opus') effort = wanted.tier === 'stuck' ? 'xhigh' : 'high';
      family = replacement;
    } else if (context.codexFallback && context.codex.signedIn && !(context.codex.limitedUntil && Date.parse(context.codex.limitedUntil) > now)) {
      return codexPick(`Every Claude model is at its limit${until(families[family].limitedUntil)}, so Codex took this one`);
    } else {
      notes.push(`${explain}; trying anyway`);
    }
  }

  const state = families[family];
  return { ...base, agent: 'claude', model: state.model, modelName: state.name, effort, notes };
}

/** Plain summary for the chat label, e.g. "Auto: small change" */
export function describePick(pick: AutoPick): string {
  return `Auto: ${pick.reason}`;
}
