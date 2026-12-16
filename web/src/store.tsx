import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { get, openProjectStream, post, put, type StreamEvent } from './api';
import type { AgentModels, AutoSummary, ChatMessage, GitStatus, Project, Run, Selection, UpdateInfo } from './types';

export interface Toast {
  id: number;
  tone: 'info' | 'error' | 'success';
  text: string;
}

export interface JobState {
  id: string;
  kind: string;
  status: string;
  log: string[];
  error?: string | null;
}

export interface PreviewState {
  url: string | null;
  status: string;
  enginePort?: number | null;
}

interface WorkspaceValue {
  status: any;
  models: { claude: AgentModels | null; codex: AgentModels | null };
  /** What each model can do right now, Auto settings and plan usage */
  auto: AutoSummary | null;
  refreshAuto: (refresh?: boolean) => Promise<void>;
  setAuto: (value: AutoSummary) => void;
  /** Command Handler version and update progress */
  update: UpdateInfo | null;
  refreshUpdate: (refresh?: boolean) => Promise<void>;
  projects: Project[];
  project: Project | null;
  projectId: string | null;
  messages: ChatMessage[];
  hasMoreMessages: boolean;
  run: Run | null;
  runs: Run[];
  runStatusText: string;
  git: GitStatus | null;
  preview: PreviewState;
  previewErrors: string[];
  jobs: Record<string, JobState>;
  selection: Selection | null;
  connected: boolean;
  toasts: Toast[];
  diagnostics: any | null;
  refreshStatus: () => Promise<void>;
  refreshModels: (force?: boolean) => Promise<void>;
  refreshProjects: () => Promise<void>;
  selectProject: (id: string | null) => void;
  refreshProject: () => Promise<void>;
  /** refresh=true also checks GitHub for new changes (the server limits how often) */
  refreshGit: (refresh?: boolean) => Promise<void>;
  refreshPreview: () => Promise<void>;
  loadOlderMessages: () => Promise<void>;
  setSelection: (selection: Selection | null) => void;
  notify: (text: string, tone?: Toast['tone']) => void;
  dismissToast: (id: number) => void;
  stopRun: () => Promise<void>;
  setRun: (run: Run | null) => void;
  revision: number;
}

const Ctx = createContext<WorkspaceValue | null>(null);

export function useWorkspace(): WorkspaceValue {
  const value = useContext(Ctx);
  if (!value) throw new Error('Workspace context missing');
  return value;
}

const requestOf = (message: ChatMessage) => message.requestId ?? message.metadata?.requestId ?? null;

function mergeMessage(list: ChatMessage[], message: ChatMessage): ChatMessage[] {
  const index = list.findIndex((item) => item.id === message.id);
  if (index === -1) {
    // The engine announces a tool the moment it starts (a temporary message without its
    // input), then sends the saved step. The saved step replaces the announcement.
    if (message.role === 'tool' && !message.metadata?.isTransientToolMessage) {
      const name = message.metadata?.toolName;
      const placeholder = list.findIndex((item) => item.metadata?.isTransientToolMessage && item.metadata?.toolName === name && requestOf(item) === requestOf(message));
      if (placeholder !== -1) return [...list.slice(0, placeholder), ...list.slice(placeholder + 1), message];
    }
    return [...list, message];
  }
  const next = list.slice();
  next[index] = { ...list[index], ...message };
  return next;
}

const LAST_PROJECT = 'wb.lastProject';

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<any>(null);
  const [models, setModels] = useState<{ claude: AgentModels | null; codex: AgentModels | null }>({ claude: null, codex: null });
  const [auto, setAuto] = useState<AutoSummary | null>(null);
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState<string | null>(() => {
    try {
      return localStorage.getItem(LAST_PROJECT);
    } catch {
      return null;
    }
  });
  const [project, setProject] = useState<Project | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [hasMoreMessages, setHasMore] = useState(false);
  const [run, setRun] = useState<Run | null>(null);
  const [runs, setRuns] = useState<Run[]>([]);
  const [runStatusText, setRunStatusText] = useState('');
  const [git, setGit] = useState<GitStatus | null>(null);
  const [preview, setPreview] = useState<PreviewState>({ url: null, status: 'stopped' });
  const [previewErrors, setPreviewErrors] = useState<string[]>([]);
  const [jobs, setJobs] = useState<Record<string, JobState>>({});
  const [selection, setSelection] = useState<Selection | null>(null);
  const [connected, setConnected] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [diagnostics, setDiagnostics] = useState<any | null>(null);
  const [revision, setRevision] = useState(0);
  const toastId = useRef(1);
  const currentId = useRef<string | null>(projectId);
  const noticeAt = useRef(new Map<string, number>());

  const notify = useCallback((text: string, tone: Toast['tone'] = 'info') => {
    const id = toastId.current++;
    setToasts((list) => [...list.slice(-3), { id, tone, text }]);
    setTimeout(() => setToasts((list) => list.filter((toast) => toast.id !== id)), tone === 'error' ? 9000 : 4500);
  }, []);
  const dismissToast = useCallback((id: number) => setToasts((list) => list.filter((toast) => toast.id !== id)), []);

  const refreshStatus = useCallback(async () => {
    try {
      setStatus(await get('/api/v1/system/status'));
    } catch {
      /* shown elsewhere */
    }
  }, []);

  const refreshModels = useCallback(async (force = false) => {
    try {
      const result = await get(`/api/v1/agents/models${force ? '?refresh=1' : ''}`);
      setModels({ claude: result.claude, codex: result.codex });
    } catch (error) {
      notify(`Could not read agent models: ${(error as Error).message}`, 'error');
    }
  }, [notify]);

  const refreshAuto = useCallback(async (refresh = false) => {
    try {
      setAuto(await (refresh ? post('/api/v1/agents/models/recheck') : get('/api/v1/agents/auto')));
    } catch {
      /* the picker falls back to the plain model list */
    }
  }, []);

  const refreshUpdate = useCallback(async (refresh = false) => {
    try {
      setUpdate(await get(`/api/v1/system/update${refresh ? '?refresh=1' : ''}`));
    } catch {
      /* offline while updating; the update screen keeps polling */
    }
  }, []);

  const refreshProjects = useCallback(async () => {
    try {
      const result = await get('/api/v1/projects');
      setProjects(result.projects);
    } catch (error) {
      notify((error as Error).message, 'error');
    }
  }, [notify]);

  const refreshProject = useCallback(async () => {
    const id = currentId.current;
    if (!id) return;
    try {
      const result = await get(`/api/v1/projects/${id}`);
      if (currentId.current !== id) return;
      setProject(result.project);
      setRun(result.activeRun);
    } catch (error) {
      if (currentId.current === id) {
        setProject(null);
        notify((error as Error).message, 'error');
      }
    }
  }, [notify]);

  const refreshGit = useCallback(async (refresh?: boolean) => {
    const id = currentId.current;
    if (!id) return;
    try {
      const result: GitStatus = await get(`/api/v1/projects/${id}/git/status${refresh === true ? '?refresh=1' : ''}`);
      if (currentId.current !== id) return;
      setGit(result);
      if (result.autoUpdated?.count) {
        const n = result.autoUpdated.count;
        notify(`⬇️ Brought in ${n} new ${n === 1 ? 'change' : 'changes'} from GitHub`, 'success');
        if (result.autoUpdated.packagesChanged) notify('📦 New packages came in. Restart the preview to install them.', 'info');
        setRevision((value) => value + 1);
      }
    } catch {
      if (currentId.current === id) setGit(null);
    }
  }, [notify]);

  const refreshPreview = useCallback(async () => {
    const id = currentId.current;
    if (!id) return;
    try {
      const result = await get(`/api/v1/projects/${id}/preview`);
      if (currentId.current === id) setPreview({ url: result.url, status: result.status ?? 'stopped', enginePort: result.enginePort });
    } catch {
      /* ignore */
    }
  }, []);

  const loadMessages = useCallback(async (id: string, offset = 0) => {
    const result = await get(`/api/v1/projects/${id}/messages?limit=80&offset=${offset}`);
    if (currentId.current !== id) return;
    setHasMore(result.hasMore);
    setMessages((list) => (offset === 0 ? result.messages : [...result.messages, ...list]));
  }, []);

  const loadOlderMessages = useCallback(async () => {
    if (!currentId.current) return;
    await loadMessages(currentId.current, messages.length);
  }, [loadMessages, messages.length]);

  const selectProject = useCallback((id: string | null) => {
    currentId.current = id;
    setProjectId(id);
    try {
      if (id) localStorage.setItem(LAST_PROJECT, id);
      else localStorage.removeItem(LAST_PROJECT);
    } catch {
      /* private mode */
    }
  }, []);

  // Load a project when selected
  useEffect(() => {
    currentId.current = projectId;
    setProject(null);
    setMessages([]);
    setRun(null);
    setRuns([]);
    setGit(null);
    setPreview({ url: null, status: 'stopped' });
    setPreviewErrors([]);
    setSelection(null);
    setDiagnostics(null);
    setRunStatusText('');
    if (!projectId) return;
    void refreshProject();
    void refreshGit(true);
    void refreshPreview();
    void loadMessages(projectId).catch(() => undefined);
    void get(`/api/v1/projects/${projectId}/runs`).then((result) => {
      if (currentId.current !== projectId) return;
      setRuns(result.runs);
      if (result.active) setRun(result.active);
    }).catch(() => undefined);
  }, [projectId, refreshProject, refreshGit, refreshPreview, loadMessages]);

  // Live events for the selected project
  useEffect(() => {
    if (!projectId) return;
    const handle = (event: StreamEvent) => {
      if (currentId.current !== projectId) return;
      if (event.source === 'engine') {
        if (event.type === 'message' && event.data?.id) {
          setMessages((list) => mergeMessage(list, event.data as ChatMessage));
        } else if (event.type === 'status') {
          const statusName = String(event.data?.status ?? '');
          if (event.data?.message) setRunStatusText(String(event.data.message));
          if (statusName === 'checkpoint_created') {
            void refreshGit();
            setRevision((value) => value + 1);
          }
        } else if (event.type === 'preview_error') {
          setPreviewErrors((list) => [...list.slice(-9), String(event.data?.message ?? 'Preview error')]);
        } else if (event.type === 'preview_success') {
          setPreviewErrors([]);
        }
        return;
      }
      const data = event.data ?? {};
      switch (event.type) {
        case 'run.started':
          setRun(data.run);
          setRunStatusText('Starting…');
          setDiagnostics(null);
          break;
        case 'run.finished':
          setRun((current) => (current && current.id !== data.run.id ? current : null));
          setRuns((list) => [data.run, ...list.filter((item) => item.id !== data.run.id)].slice(0, 30));
          setRunStatusText('');
          void refreshGit();
          void refreshPreview();
          setRevision((value) => value + 1);
          if (data.run.status === 'failed' && !data.run.auto) notify(`Run failed: ${data.run.errors?.[0] ?? 'see the chat'}`, 'error');
          // A failed run may mean the agent was signed out: refresh what the app says about sign-in
          if (data.run.status === 'failed') void refreshStatus();
          void refreshAuto();
          break;
        case 'run.notice': {
          // Retry notices can come every few seconds; one toast per run every 30 seconds is enough
          const key = String(data.runId ?? '');
          const now = Date.now();
          if (data.text && (!/trying again \(/.test(String(data.text)) || now - (noticeAt.current.get(key) ?? 0) > 30_000)) {
            noticeAt.current.set(key, now);
            notify(String(data.text), 'info');
          }
          // The run first brought in GitHub's latest: show the new state and reload open files
          if (data.refreshGit) {
            void refreshGit();
            setRevision((value) => value + 1);
          }
          break;
        }
        case 'diagnostics.started':
          setDiagnostics({ running: true });
          break;
        case 'diagnostics.finished':
          setDiagnostics({ running: false, ...data });
          break;
        case 'job.started':
          setJobs((all) => ({ ...all, [data.jobId]: { id: data.jobId, kind: data.kind, status: 'running', log: [] } }));
          break;
        case 'job.log':
          setJobs((all) => {
            const job = all[data.jobId] ?? { id: data.jobId, kind: data.kind, status: 'running', log: [] };
            return { ...all, [data.jobId]: { ...job, log: [...job.log.slice(-300), data.line] } };
          });
          break;
        case 'job.finished':
          setJobs((all) => ({ ...all, [data.jobId]: { ...(all[data.jobId] ?? { id: data.jobId, kind: data.kind, log: [] }), status: data.status, error: data.error } }));
          void refreshGit();
          setRevision((value) => value + 1);
          break;
        default:
          break;
      }
    };
    const close = openProjectStream(projectId, handle, setConnected);
    return () => {
      close();
      setConnected(false);
    };
  }, [projectId, refreshGit, refreshPreview, notify]);

  // Low disk: one heads-up per session well before it starts breaking things
  useEffect(() => {
    const disk = (status as { disk?: { free: number } | null } | null)?.disk;
    if (!disk || disk.free >= 3 * 1024 ** 3 || disk.free < 600 * 1024 ** 2) return;
    try {
      if (sessionStorage.getItem('wb.diskWarned')) return;
      sessionStorage.setItem('wb.diskWarned', '1');
    } catch {
      /* private mode: warn anyway */
    }
    notify(`The server has ${(disk.free / 1024 ** 3).toFixed(1)} GB of disk left. Removing projects you're done with keeps things running smoothly.`, 'info');
  }, [status, notify]);

  // Coming back from Lovable (or anywhere) checks GitHub for new changes
  useEffect(() => {
    if (!projectId) return;
    const check = () => {
      if (document.visibilityState === 'visible') void refreshGit(true);
    };
    document.addEventListener('visibilitychange', check);
    window.addEventListener('focus', check);
    const timer = window.setInterval(check, 180_000);
    return () => {
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('focus', check);
      window.clearInterval(timer);
    };
  }, [projectId, refreshGit]);

  useEffect(() => {
    void refreshStatus();
    void refreshProjects();
    void refreshModels();
    void refreshAuto();
    void refreshUpdate();
    // Times in messages ("at its limit until 3 PM") use the owner's own time zone
    try {
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (zone && sessionStorage.getItem('wb.zone') !== zone) void put('/api/v1/settings/timezone', { zone }).then(() => sessionStorage.setItem('wb.zone', zone)).catch(() => undefined);
    } catch {
      /* private mode */
    }
    // Checks pause while the app is in the background and catch up the moment it's back
    const visible = () => document.visibilityState === 'visible';
    const timer = setInterval(() => visible() && void refreshStatus(), 60_000);
    const slow = setInterval(() => { if (visible()) { void refreshAuto(); void refreshUpdate(); } }, 10 * 60_000);
    const back = () => visible() && void refreshStatus();
    document.addEventListener('visibilitychange', back);
    return () => { clearInterval(timer); clearInterval(slow); document.removeEventListener('visibilitychange', back); };
  }, [refreshStatus, refreshProjects, refreshModels, refreshAuto, refreshUpdate]);

  // Keep the preview URL fresh while it starts
  useEffect(() => {
    if (preview.status !== 'starting') return;
    const timer = setInterval(() => void refreshPreview(), 2500);
    return () => clearInterval(timer);
  }, [preview.status, refreshPreview]);

  const stopRun = useCallback(async () => {
    if (!currentId.current) return;
    try {
      await post(`/api/v1/projects/${currentId.current}/runs/stop`);
      setRunStatusText('Stopping…');
    } catch (error) {
      notify((error as Error).message, 'error');
    }
  }, [notify]);

  const value = useMemo<WorkspaceValue>(
    () => ({
      status, models, auto, refreshAuto, setAuto, update, refreshUpdate, projects, project, projectId, messages, hasMoreMessages, run, runs, runStatusText, git, preview, previewErrors, jobs, selection, connected, toasts, diagnostics, revision,
      refreshStatus, refreshModels, refreshProjects, selectProject, refreshProject, refreshGit, refreshPreview, loadOlderMessages, setSelection, notify, dismissToast, stopRun, setRun,
    }),
    [status, models, auto, refreshAuto, update, refreshUpdate, projects, project, projectId, messages, hasMoreMessages, run, runs, runStatusText, git, preview, previewErrors, jobs, selection, connected, toasts, diagnostics, revision,
      refreshStatus, refreshModels, refreshProjects, selectProject, refreshProject, refreshGit, refreshPreview, loadOlderMessages, notify, dismissToast, stopRun],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
