export type Agent = 'claude' | 'codex';
export type Mode = 'plan' | 'build';

export interface Profile {
  framework: string;
  frameworks: string[];
  packageManager: string;
  scripts: Record<string, string>;
  previewScript: string | null;
  typescript: boolean;
  supabase: { projectRef: string | null; migrations: string[]; functions: string[]; clientEnvNames: string[]; clientFile: string | null } | null;
  lovable: boolean;
  notes: string[];
}

export interface Project {
  id: string;
  name: string;
  description: string | null;
  lastActiveAt: string | null;
  source: 'github' | 'engine';
  repo: { fullName: string; defaultBranch: string; htmlUrl: string; private: boolean } | null;
  baseBranch: string | null;
  profile: Profile | null;
  settings: { agent: Agent; model: string | null; effort: string | null; autoRepair: number };
  vercel: { projectId: string; projectName: string; teamId: string | null } | null;
  /** How it started: imported (may be shared with Lovable), created here, or copied into its own repo */
  origin?: { kind: 'imported' | 'created' | 'copied'; from?: string | null; at: string } | null;
  /** Created or copied: a repository of its own that nothing else writes to */
  independent?: boolean;
  ownBackend?: { url: string; ref: string | null; at: string } | null;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system' | 'tool';
  messageType: string;
  content: string;
  metadata?: Record<string, any> | null;
  requestId?: string | null;
  cliSource?: string | null;
  createdAt: string;
  isStreaming?: boolean;
}

export interface Run {
  id: string;
  projectId: string;
  mode: Mode;
  agent: Agent;
  model: string | null;
  /** The model the engine actually ran (display name); missing on runs from before it was recorded */
  modelName?: string | null;
  replyStyle?: 'friendly' | 'detailed';
  effort: string | null;
  prompt: string;
  kind: 'user' | 'repair';
  repairAttempt: number;
  status: 'running' | 'succeeded' | 'failed' | 'stopped';
  branch: string;
  checkpoint: string | null;
  changedFiles: string[];
  planVerified: boolean | null;
  errors: string[];
  diagnostics: { ok: boolean; errorCount: number } | null;
  startedAt: string;
  finishedAt: string | null;
  /** Set when Auto picked the agent, model and effort */
  auto?: AutoPick | null;
  /** The run this one retried on another model after a limit or refusal */
  retryOf?: string | null;
}

export type Family = 'fable' | 'opus' | 'sonnet' | 'haiku';
export type AutoStyle = 'balanced' | 'save' | 'best';

export interface AutoPick {
  agent: Agent;
  model: string;
  modelName: string;
  effort: string | null;
  tier: 'question' | 'small' | 'standard' | 'big' | 'stuck' | 'repair';
  reason: string;
  notes: string[];
  signals: string[];
  score: number;
}

export interface FamilyState {
  family: Family;
  model: string;
  name: string;
  listed: boolean;
  needsCredits: boolean;
  unavailable: string | null;
  limitedUntil: string | null;
  limitReason: string | null;
  utilization: number | null;
}

export interface UsageWindow { utilization: number | null; resetsAt: string | null }

export interface PlanUsage {
  available: boolean;
  subscription: string | null;
  fiveHour: UsageWindow | null;
  week: UsageWindow | null;
  weekOpus: UsageWindow | null;
  weekSonnet: UsageWindow | null;
  models: Array<UsageWindow & { name: string }>;
  extraUsage: { enabled: boolean; utilization: number | null } | null;
  detectedAt: string;
  error?: string;
}

export interface AutoSummary {
  style: AutoStyle;
  extraCredits: boolean;
  codexFallback: boolean;
  claude: { signedIn: boolean; families: FamilyState[] };
  codex: { signedIn: boolean; model: string | null; name: string | null; efforts: string[]; limitedUntil: string | null };
  usage: PlanUsage | null;
}

export interface UpdateInfo {
  enabled: boolean;
  current: { commit: string; short: string; subject: string; date: string } | null;
  latest: { commit: string; short: string; subject: string; date: string; behind: number; changes: Array<{ short: string; subject: string; date: string }> } | null;
  latestError: string | null;
  job: { phase: 'requested' | 'downloading' | 'installing' | 'done' | 'failed'; message: string; at: string; startedAt: string | null; from: string | null; to: string | null } | null;
  log: string[];
}

export interface SkillInfo { name: string; description: string; files: number; bytes: number; updatedAt: string }

export interface ModelInfo {
  id: string;
  name: string;
  description?: string;
  resolvedModel?: string;
  efforts: string[];
  defaultEffort?: string;
}

export interface AgentModels {
  agent: Agent;
  source: string;
  detectedAt: string;
  models: ModelInfo[];
  error?: string;
}

export interface GitStatus {
  branch: string;
  head: string | null;
  base: string | null;
  mergeBase: string | null;
  ahead: number;
  behind: number;
  uncommitted: string[];
  upstream: string | null;
  unpushed: number | null;
  isProtected: boolean;
  /** Where Send goes: straight to the base branch, or a working branch for a pull request */
  mode?: 'base' | 'branch';
  /** Files still being combined after a conflict, or null */
  merging?: string[] | null;
  /** Files that would conflict if GitHub's latest were brought in now (worked out without touching anything) */
  conflicts?: string[] | null;
  lastFetchedAt?: string | null;
  fetchError?: string | null;
  autoUpdated?: { count: number; packagesChanged: boolean } | null;
  repoUrl?: string | null;
}

export interface Selection {
  selector: string;
  tag: string;
  text: string;
  route: string;
}
