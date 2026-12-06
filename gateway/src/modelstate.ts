/**
 * What each model can do right now, for Auto and for the model picker: whether the signed-in
 * account lists it, whether it bills extra credits, whether runs found it refused or at a limit,
 * and how much of its plan usage windows are used. Detection and usage are read by the engine
 * without spending usage; refusals and limits are learned from runs and kept in
 * data/model-health.json until they expire.
 */

import path from 'node:path';
import { config } from './config.js';
import { engine } from './engine.js';
import { readJsonFile, writeJsonFile } from './util.js';
import { readSetting } from './settings.js';
import { FAMILIES, type AutoContext, type AutoStyle, type Family, type FamilyState } from './auto.js';
import type { Agent } from './runs.js';

interface DetectedModel { id: string; name: string; description?: string; resolvedModel?: string; efforts: string[]; defaultEffort?: string }
interface AgentModels { agent: Agent; source: string; detectedAt: string; models: DetectedModel[]; error?: string }
export interface PlanUsageWindow { utilization: number | null; resetsAt: string | null }
export interface PlanUsage {
  available: boolean;
  subscription: string | null;
  fiveHour: PlanUsageWindow | null;
  week: PlanUsageWindow | null;
  weekOpus: PlanUsageWindow | null;
  weekSonnet: PlanUsageWindow | null;
  models: Array<PlanUsageWindow & { name: string }>;
  extraUsage: { enabled: boolean; utilization: number | null } | null;
  detectedAt: string;
  error?: string;
}

interface HealthEntry { state: 'unavailable' | 'limited' | 'credits'; reason: string; until: string | null; at: string }

const healthFile = () => path.join(config.dataDir, 'model-health.json');
const readHealth = () => readJsonFile<Record<string, HealthEntry>>(healthFile(), {});
const NAME: Record<Family, string> = { fable: 'Claude Fable', opus: 'Claude Opus', sonnet: 'Claude Sonnet', haiku: 'Claude Haiku' };

function writeHealth(all: Record<string, HealthEntry>) {
  const now = Date.now();
  for (const [key, entry] of Object.entries(all)) {
    if (entry.until && Date.parse(entry.until) < now) delete all[key];
  }
  writeJsonFile(healthFile(), all);
}

export function clearModelHealth(): void {
  writeJsonFile(healthFile(), {});
}

/* ------------------------------------------------------------------ detection */

let modelsCache: { at: number; value: { claude: AgentModels; codex: AgentModels } } | null = null;
let usageCache: { at: number; value: PlanUsage } | null = null;
let usageLoading: Promise<PlanUsage | null> | null = null;

export async function readModels(refresh = false): Promise<{ claude: AgentModels; codex: AgentModels }> {
  if (!refresh && modelsCache && Date.now() - modelsCache.at < 60_000) return modelsCache.value;
  const value = await engine<{ claude: AgentModels; codex: AgentModels }>('/api/workbench/models', { query: { refresh: refresh ? '1' : undefined }, timeoutMs: 120_000 });
  modelsCache = { at: Date.now(), value };
  return value;
}

/** Plan usage; a stale copy is returned at once while a fresh one loads, so runs never wait on it */
export async function readUsage(refresh = false, wait = false): Promise<PlanUsage | null> {
  const fresh = usageCache && Date.now() - usageCache.at < 90_000;
  if (!refresh && fresh) return usageCache!.value;
  if (!usageLoading) {
    usageLoading = engine<PlanUsage>('/api/workbench/usage', { query: { refresh: refresh ? '1' : undefined }, timeoutMs: 60_000 })
      .then((value) => {
        if (!value.error) usageCache = { at: Date.now(), value };
        return value;
      })
      .catch(() => null)
      .finally(() => { usageLoading = null; });
  }
  if (wait || !usageCache) {
    const loaded = await Promise.race([usageLoading, new Promise<null>((resolve) => setTimeout(() => resolve(null), wait ? 60_000 : 2_500))]);
    return loaded ?? usageCache?.value ?? null;
  }
  return usageCache.value;
}

/* ---------------------------------------------------------------- learning */

const LIMIT = /you'?ve hit your (session|weekly|opus|sonnet|fable|haiku)? ?limit|usage limit|\[rate_limit\]|limit reached|rate.?limit/i;
const UNAVAILABLE = /not available with the claude|restricted by your organi[sz]ation|organi[sz]ation restricts model|is not a recognized model|model_not_found|\bnot found\b.*model|model .* not found|does not support this model|issue with the selected model/i;
const CREDITS = /requires? usage credits|usage credits required|credit balance is too low|out of credits/i;

const familyIn = (text: string): Family | null => FAMILIES.find((family) => new RegExp(`\\b${family}\\b`, 'i').test(text)) ?? null;

function keyFor(agent: Agent, model: string | null): string {
  if (agent === 'codex') return 'codex:*';
  return `claude:${familyIn(model ?? '') ?? 'opus'}`;
}

/** Reads a failed run's errors; returns what was learned so the caller can retry on another model */
export function learnFromRun(agent: Agent, model: string | null, errors: string[]): { kind: 'limit' | 'unavailable' | 'credits'; scope: string; text: string } | null {
  const text = errors.join(' ').slice(0, 2000);
  if (!text) return null;
  const all = readHealth();
  const at = new Date().toISOString();
  let learned: { kind: 'limit' | 'unavailable' | 'credits'; scope: string; text: string } | null = null;
  if (CREDITS.test(text)) {
    const key = keyFor(agent, model);
    all[key] = { state: 'credits', reason: 'needs extra usage credits', until: new Date(Date.now() + 24 * 3600_000).toISOString(), at };
    learned = { kind: 'credits', scope: key, text };
  } else if (UNAVAILABLE.test(text)) {
    const key = keyFor(agent, model);
    all[key] = { state: 'unavailable', reason: 'not on this plan', until: new Date(Date.now() + 24 * 3600_000).toISOString(), at };
    learned = { kind: 'unavailable', scope: key, text };
  } else if (LIMIT.test(text)) {
    const which = /you'?ve hit your (\w+) limit/i.exec(text)?.[1]?.toLowerCase();
    const family = which && FAMILIES.includes(which as Family) ? (which as Family) : null;
    const key = agent === 'codex' ? 'codex:*' : family ? `claude:${family}` : 'claude:*';
    // Until the usage read gives the exact reset time, assume an hour
    all[key] = { state: 'limited', reason: family ? `${family} limit reached` : 'usage limit reached', until: new Date(Date.now() + 3600_000).toISOString(), at };
    learned = { kind: 'limit', scope: key, text };
  }
  if (learned) {
    writeHealth(all);
    if (learned.kind === 'limit' && agent === 'claude') void readUsage(true);
  }
  return learned;
}

/** A rate_limit status from a live run (Claude Code's rate_limit_event) */
export function learnFromRateLimit(info: Record<string, unknown>): void {
  if (info.status !== 'rejected') return;
  const type = String(info.rateLimitType ?? '');
  const raw = Number(info.resetsAt);
  const until = Number.isFinite(raw) && raw > 0 ? new Date(raw < 1e12 ? raw * 1000 : raw).toISOString() : new Date(Date.now() + 3600_000).toISOString();
  const family = /opus/.test(type) ? 'opus' : /sonnet/.test(type) ? 'sonnet' : null;
  const key = family ? `claude:${family}` : 'claude:*';
  const all = readHealth();
  all[key] = { state: 'limited', reason: type === 'five_hour' ? '5-hour limit reached' : type.startsWith('seven_day') ? 'weekly limit reached' : 'usage limit reached', until, at: new Date().toISOString() };
  writeHealth(all);
}

/* ------------------------------------------------------------------ states */

/** "claude-opus-5-5" -> "Claude Opus 5.5" */
export function prettyName(id: string | null | undefined): string | null {
  const match = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id ?? '');
  if (!match) return null;
  return `Claude ${match[1].charAt(0).toUpperCase()}${match[1].slice(1)} ${match[2]}${match[3] ? `.${match[3]}` : ''}`;
}

const max = (...values: Array<number | null | undefined>) => {
  const numbers = values.filter((value): value is number => typeof value === 'number');
  return numbers.length ? Math.max(...numbers) : null;
};

function windowsFor(family: Family, usage: PlanUsage | null): PlanUsageWindow[] {
  if (!usage?.available) return [];
  const shared = [usage.fiveHour, usage.week].filter(Boolean) as PlanUsageWindow[];
  const named = usage.models.filter((row) => row.name.toLowerCase().includes(family));
  if (family === 'opus') return [...shared, ...(usage.weekOpus ? [usage.weekOpus] : []), ...named];
  if (family === 'sonnet') return [...shared, ...(usage.weekSonnet ? [usage.weekSonnet] : []), ...named];
  return [...shared, ...named];
}

export function familyStates(models: AgentModels | null, usage: PlanUsage | null): Record<Family, FamilyState> {
  const health = readHealth();
  const now = Date.now();
  const live = (entry: HealthEntry | undefined) => (entry && (!entry.until || Date.parse(entry.until) > now) ? entry : undefined);
  const detected = models && !models.error ? models.models : [];
  const states = {} as Record<Family, FamilyState>;
  for (const family of FAMILIES) {
    const matches = detected.filter((model) => `${model.id} ${model.resolvedModel ?? ''} ${model.name}`.toLowerCase().includes(family));
    const best = matches.find((model) => model.id === family) ?? matches.find((model) => model.id !== 'default') ?? matches[0];
    const listed = Boolean(best) || (!detected.length && family !== 'fable');
    const entry = live(health[`claude:${family}`]);
    const everything = live(health['claude:*']);
    const windows = windowsFor(family, usage);
    const full = windows.find((window) => (window.utilization ?? 0) >= 100);
    const limited = entry?.state === 'limited' ? entry : everything?.state === 'limited' ? everything : null;
    states[family] = {
      family,
      model: best && best.id !== 'default' ? best.id : family,
      name: prettyName(best?.resolvedModel) ?? prettyName(best?.id) ?? (best?.name && !/default/i.test(best.name) ? (/claude/i.test(best.name) ? best.name : `Claude ${best.name}`) : NAME[family]),
      listed,
      needsCredits: Boolean(best?.description && /usage credits|extra usage|requires credits/i.test(best.description)) || entry?.state === 'credits',
      unavailable: entry?.state === 'unavailable' ? entry.reason : null,
      limitedUntil: limited?.until ?? full?.resetsAt ?? null,
      limitReason: limited?.reason ?? (full ? 'usage limit reached' : null),
      utilization: max(...windows.map((window) => window.utilization)),
    };
  }
  return states;
}

export async function autoContext(preferredAgent: Agent, options: { refresh?: boolean } = {}): Promise<AutoContext> {
  const [models, usage] = await Promise.all([readModels(options.refresh).catch(() => null), readUsage(options.refresh)]);
  const health = readHealth();
  const codexLimit = health['codex:*'];
  const codexModels = models?.codex && !models.codex.error ? models.codex.models : [];
  const codexDefault = codexModels[0] ?? null;
  const style = readSetting('auto.style');
  return {
    style: (['balanced', 'save', 'best'] as AutoStyle[]).includes(style as AutoStyle) ? (style as AutoStyle) : 'balanced',
    allowExtraCredits: readSetting('auto.extraCredits') === '1',
    // Off unless the owner turns it on: Auto stays with Claude rather than switching agents mid-chat
    codexFallback: readSetting('auto.codexFallback') === '1',
    preferredAgent,
    claude: { signedIn: !models?.claude?.error, families: familyStates(models?.claude ?? null, usage) },
    codex: {
      signedIn: codexModels.length > 0,
      model: codexDefault?.id ?? null,
      name: codexDefault?.name ?? null,
      efforts: codexDefault?.efforts ?? [],
      limitedUntil: codexLimit?.state === 'limited' ? codexLimit.until : null,
    },
  };
}
