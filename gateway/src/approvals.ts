/**
 * Explicit approval for high-risk actions.
 *
 * The client first asks for an approval: the gateway answers with a plain
 * summary of exactly what will happen and a confirmation phrase. The action
 * endpoint then needs that approval id and the phrase typed back, within ten
 * minutes, once. The approved parameters are frozen, so the action cannot be
 * swapped for a different one after the owner read the summary.
 */

import crypto from 'node:crypto';
import { audit } from './audit.js';
import { HttpError, newId } from './util.js';

export type ApprovalAction =
  | 'git.push'
  | 'github.pull_request'
  | 'vercel.deploy_preview'
  | 'vercel.deploy_production'
  | 'database.apply_migrations'
  | 'database.restore'
  | 'checkpoint.restore'
  | 'database.copy_secrets'
  | 'database.copy_storage'
  | 'database.deploy_functions'
  | 'project.remove'
  | 'system.update';

interface Approval {
  id: string;
  action: ApprovalAction;
  projectId: string;
  params: Record<string, unknown>;
  phrase: string;
  summary: string[];
  expiresAt: number;
  used: boolean;
}

const approvals = new Map<string, Approval>();
const TTL = 10 * 60_000;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function requestApproval(action: ApprovalAction, projectId: string, params: Record<string, unknown>, summary: string[], phrase: string) {
  for (const [id, approval] of approvals) if (approval.expiresAt < Date.now()) approvals.delete(id);
  const approval: Approval = { id: newId('apv'), action, projectId, params, phrase, summary, expiresAt: Date.now() + TTL, used: false };
  approvals.set(approval.id, approval);
  audit({ action: `approval.requested`, projectId, outcome: 'started', detail: { approvalId: approval.id, for: action, params } });
  return { approvalId: approval.id, action, summary, phrase, expiresAt: new Date(approval.expiresAt).toISOString() };
}

export function normalizePhrase(value: string): string {
  return value.normalize('NFKC').replace(/[\u2010-\u2015\u2212]/g, '-').replace(/\s+/g, ' ').trim().toLowerCase();
}

export function consumeApproval(approvalId: unknown, typed: unknown, action: ApprovalAction, projectId: string, params: Record<string, unknown>): void {
  const approval = typeof approvalId === 'string' ? approvals.get(approvalId) : undefined;
  const fail = (message: string) => {
    audit({ action: `approval.rejected`, projectId, outcome: 'denied', detail: { approvalId, for: action, reason: message } });
    return new HttpError(403, message, 'approval_required');
  };
  if (!approval) throw fail('This action needs an approval. Request one first.');
  if (approval.used) throw fail('That approval was already used.');
  if (approval.expiresAt < Date.now()) throw fail('That approval expired. Request a new one.');
  if (approval.action !== action || approval.projectId !== projectId) throw fail('That approval is for a different action.');
  if (canonical(approval.params) !== canonical(params)) throw fail('The action changed after it was approved. Request a new approval.');
  // Compared without regard to capitals, extra spaces or the curly dashes a phone keyboard
  // may substitute; the approval is still bound to its exact action and parameters above.
  const supplied = Buffer.from(normalizePhrase(String(typed ?? '')));
  const expected = Buffer.from(normalizePhrase(approval.phrase));
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) throw fail('The confirmation text does not match.');
  approval.used = true;
  audit({ action: `approval.granted`, projectId, outcome: 'ok', detail: { approvalId: approval.id, for: action, params } });
}
