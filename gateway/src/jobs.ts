/**
 * Long operations (import, push, deploys, database steps) run as jobs: the API
 * answers at once with a job id, progress streams over the project's events, and
 * the job record survives until the gateway restarts (outcomes are also audited).
 */

import { emit } from './events.js';
import { audit } from './audit.js';
import { HttpError, newId } from './util.js';

export interface Job {
  id: string;
  kind: string;
  projectId: string;
  status: 'running' | 'succeeded' | 'failed';
  log: string[];
  result?: unknown;
  error?: string;
  /** The HttpError code and details of a failure, so the app can offer the right next step */
  errorCode?: string;
  errorDetails?: unknown;
  startedAt: string;
  finishedAt?: string;
}

const jobs = new Map<string, Job>();
const running = new Map<string, string>();

export function startJob(
  kind: string,
  projectId: string,
  work: (log: (line: string) => void, job: Job) => Promise<unknown>,
  options: { exclusiveKey?: string; detail?: Record<string, unknown> } = {},
): Job {
  if (options.exclusiveKey && running.has(options.exclusiveKey)) {
    throw new HttpError(409, 'That operation is already running for this project', 'busy', { jobId: running.get(options.exclusiveKey) });
  }
  const job: Job = { id: newId('job'), kind, projectId, status: 'running', log: [], startedAt: new Date().toISOString() };
  jobs.set(job.id, job);
  if (options.exclusiveKey) running.set(options.exclusiveKey, job.id);
  const log = (line: string) => {
    const clean = line.replace(/\u001b\[[0-9;]*m/g, '').slice(0, 2000);
    job.log.push(clean);
    if (job.log.length > 2000) job.log.splice(0, job.log.length - 2000);
    emit(projectId, 'job.log', { jobId: job.id, kind, line: clean });
  };
  emit(projectId, 'job.started', { jobId: job.id, kind });
  audit({ action: `job.${kind}`, projectId, outcome: 'started', detail: { jobId: job.id, ...options.detail } });
  void (async () => {
    try {
      job.result = await work(log, job);
      job.status = 'succeeded';
    } catch (error) {
      job.status = 'failed';
      job.error = error instanceof Error ? error.message : String(error);
      if (error instanceof HttpError) {
        job.errorCode = error.code;
        job.errorDetails = error.details;
      }
      log(`Failed: ${job.error}`);
    } finally {
      job.finishedAt = new Date().toISOString();
      if (options.exclusiveKey) running.delete(options.exclusiveKey);
      emit(projectId, 'job.finished', { jobId: job.id, kind, status: job.status, error: job.error ?? null, errorCode: job.errorCode ?? null, result: (job.result ?? null) as Record<string, unknown> | null });
      audit({ action: `job.${kind}`, projectId, outcome: job.status === 'succeeded' ? 'ok' : 'failed', detail: { jobId: job.id, error: job.error, result: job.result } });
    }
  })();
  return job;
}

export function isJobRunning(exclusiveKey: string): boolean {
  return running.has(exclusiveKey);
}

export function getJob(id: string): Job {
  const job = jobs.get(id);
  if (!job) throw new HttpError(404, 'No such job', 'not_found');
  return job;
}

export function listJobs(projectId?: string): Job[] {
  return [...jobs.values()]
    .filter((job) => !projectId || job.projectId === projectId)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .slice(0, 50)
    .map((job) => ({ ...job, log: job.log.slice(-40) }));
}
