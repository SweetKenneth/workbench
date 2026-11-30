/**
 * SHPBL governance hook (disabled).
 *
 * The workspace pipeline already has the shape SHPBL governs:
 *   Intent → Plan → Build → Verify → Approve → Deploy
 * Each sensitive stage calls governanceCheck() first. With WORKBENCH_GOVERNANCE=off
 * (the default) every check answers "allowed" and records nothing extra.
 *
 * Turning it on later means implementing `shpblProvider` against the real SHPBL
 * API (Build Intent approval, FAILSAFE backup before database steps) and testing
 * it; nothing else in the gateway has to change.
 */

import { config } from './config.js';
import { audit } from './audit.js';

export type GovernedStage = 'intent' | 'plan' | 'build' | 'verify' | 'approve' | 'deploy' | 'database';

export interface GovernanceRequest {
  stage: GovernedStage;
  projectId: string;
  summary: string;
  detail?: Record<string, unknown>;
}

export interface GovernanceDecision {
  allowed: boolean;
  reason: string;
  provider: string;
  /** e.g. a FAILSAFE backup id or a SHPBL Build Intent id the decision relied on */
  evidence?: Record<string, unknown>;
}

export interface GovernanceProvider {
  name: string;
  check(request: GovernanceRequest): Promise<GovernanceDecision>;
}

const offProvider: GovernanceProvider = {
  name: 'off',
  async check() {
    return { allowed: true, reason: 'governance disabled', provider: 'off' };
  },
};

/** Placeholder that refuses to pretend: enabling it without an implementation blocks sensitive stages. */
const shpblProvider: GovernanceProvider = {
  name: 'shpbl',
  async check(request) {
    if (request.stage === 'plan' || request.stage === 'intent') {
      return { allowed: true, reason: 'read-only stage', provider: 'shpbl' };
    }
    return {
      allowed: false,
      reason: 'SHPBL governance is selected but not implemented yet. Set WORKBENCH_GOVERNANCE=off or finish the SHPBL adapter.',
      provider: 'shpbl',
    };
  },
};

function provider(): GovernanceProvider {
  return config.governance.provider === 'shpbl' ? shpblProvider : offProvider;
}

export async function governanceCheck(request: GovernanceRequest): Promise<GovernanceDecision> {
  const decision = await provider().check(request);
  if (decision.provider !== 'off') {
    audit({ action: `governance.${request.stage}`, projectId: request.projectId, outcome: decision.allowed ? 'ok' : 'denied', detail: { reason: decision.reason, evidence: decision.evidence } });
  }
  return decision;
}

export function governanceInfo() {
  return {
    provider: provider().name,
    enabled: provider().name !== 'off',
    pipeline: ['intent', 'plan', 'build', 'verify', 'approve', 'deploy'],
    governedStages: ['build', 'approve', 'deploy', 'database'],
    status: provider().name === 'off' ? 'Disabled. Every stage is allowed by the workspace’s own approvals.' : 'SHPBL adapter selected (not implemented: sensitive stages are blocked).',
  };
}
