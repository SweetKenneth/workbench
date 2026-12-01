import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { patch, post } from '../api';
import { useWorkspace } from '../store';
import { Icon } from '../icons';
import type { Agent, Mode } from '../types';

export const EFFORT_LABEL: Record<string, string> = { none: 'None', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra' };

interface Attachment {
  name: string;
  base64: string;
  mimeType: string;
  preview: string;
}

function historyKey(projectId: string) {
  return `wb.prompts.${projectId}`;
}

export function Composer({ mobile, prefill, onSent }: { mobile?: boolean; prefill: { text: string; mode: Mode; nonce: number } | null; onSent: () => void }) {
  const { project, projectId, models, run, runs, selection, setSelection, notify, refreshProject, git } = useWorkspace();
  const [text, setText] = useState('');
  const [mode, setMode] = useState<Mode>(() => (localStorage.getItem('wb.mode') as Mode) || 'plan');
  const [agent, setAgent] = useState<Agent>('claude');
  const [model, setModel] = useState<string>('');
  const [effort, setEffort] = useState<string>('');
  const [images, setImages] = useState<Attachment[]>([]);
  const [busy, setBusy] = useState(false);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [picker, setPicker] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!project) return;
    setAgent(project.settings.agent);
    setModel(project.settings.model ?? '');
    setEffort(project.settings.effort ?? '');
  }, [project?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!prefill) return;
    setText(prefill.text);
    setMode(prefill.mode);
    area.current?.focus();
    requestAnimationFrame(() => {
      const el = area.current;
      if (!el || !mobile) return;
      el.style.height = 'auto';
      el.style.height = `${el.scrollHeight}px`;
    });
  }, [prefill]); // eslint-disable-line react-hooks/exhaustive-deps

  const agentModels = models[agent];
  const modelList = agentModels?.models ?? [];
  const current = modelList.find((item) => item.id === model);
  const efforts = current?.efforts ?? [];

  const persist = (next: { agent?: Agent; model?: string | null; effort?: string | null }) => {
    if (!projectId) return;
    void patch(`/api/v1/projects/${projectId}`, next).then(() => refreshProject()).catch((error) => notify((error as Error).message, 'error'));
  };

  const blockedReason = useMemo(() => {
    if (mode === 'build' && git?.isProtected && project?.source === 'github') return `You are on ${git.branch}. Start a working branch in Project before building.`;
    return '';
  }, [mode, git, project]);

  async function send() {
    if (!projectId || !text.trim() || busy || run) return;
    setBusy(true);
    try {
      await post(`/api/v1/projects/${projectId}/runs`, {
        prompt: text.trim(),
        mode,
        agent,
        model: model || null,
        effort: effort || null,
        images: images.map(({ name, base64, mimeType }) => ({ name, base64, mimeType })),
        selection,
      });
      const history = JSON.parse(localStorage.getItem(historyKey(projectId)) ?? '[]') as string[];
      localStorage.setItem(historyKey(projectId), JSON.stringify([text.trim(), ...history.filter((item) => item !== text.trim())].slice(0, 30)));
      setText('');
      if (area.current) area.current.style.height = '';
      setImages([]);
      setSelection(null);
      setHistoryIndex(-1);
      onSent();
    } catch (error) {
      notify((error as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void send();
      return;
    }
    if (!projectId) return;
    if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && !text.includes('\n') && (text === '' || historyIndex >= 0)) {
      const history = JSON.parse(localStorage.getItem(historyKey(projectId)) ?? '[]') as string[];
      if (history.length === 0) return;
      event.preventDefault();
      const next = event.key === 'ArrowUp' ? Math.min(history.length - 1, historyIndex + 1) : historyIndex - 1;
      setHistoryIndex(next);
      setText(next >= 0 ? history[next] : '');
    }
  }

  async function addImages(files: FileList | null) {
    if (!files) return;
    const next: Attachment[] = [];
    for (const file of Array.from(files).slice(0, 6 - images.length)) {
      if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type)) continue;
      if (file.size > 8 * 1024 * 1024) {
        notify(`${file.name} is over 8 MB`, 'error');
        continue;
      }
      const dataUrl = await new Promise<string>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.readAsDataURL(file);
      });
      next.push({ name: file.name, base64: dataUrl.split(',')[1], mimeType: file.type, preview: dataUrl });
    }
    setImages((list) => [...list, ...next]);
  }

  if (!project) return null;

  const pickers = (
    <>
      <select
        className="select"
        value={agent}
        aria-label="Agent"
        onChange={(e) => {
          const next = e.target.value as Agent;
          setAgent(next);
          setModel('');
          setEffort('');
          persist({ agent: next, model: null, effort: null });
        }}
      >
        <option value="claude">{mobile ? 'Claude' : 'Claude Code'}</option>
        <option value="codex">Codex</option>
      </select>
      <select
        className="select"
        value={model}
        aria-label="Model"
        title={agentModels?.error ?? (agentModels ? `Detected with ${agentModels.source}` : 'Detecting models')}
        onChange={(e) => {
          setModel(e.target.value);
          setEffort('');
          persist({ model: e.target.value || null, effort: null });
        }}
      >
        <option value="">{mobile ? 'Account default model' : 'Account default'}</option>
        {modelList.map((item) => (
          <option key={item.id} value={item.id}>{item.name}</option>
        ))}
      </select>
      {efforts.length > 0 && (
        <select
          className="select"
          value={effort}
          aria-label="Reasoning effort"
          onChange={(e) => {
            setEffort(e.target.value);
            persist({ effort: e.target.value || null });
          }}
        >
          <option value="">Default effort</option>
          {efforts.map((level) => <option key={level} value={level}>{EFFORT_LABEL[level] ?? level}</option>)}
        </select>
      )}
    </>
  );

  return (
    <div className={`composer ${mode}`}>
      {(selection || images.length > 0) && (
        <div className="composer-attachments">
          {selection && (
            <span className="chip">
              <Icon name="target" size={13} /> &lt;{selection.tag}&gt; {selection.text ? `“${selection.text.slice(0, 32)}”` : selection.selector.slice(0, 40)}
              <button onClick={() => setSelection(null)} aria-label="Remove selected element"><Icon name="close" size={12} /></button>
            </span>
          )}
          {images.map((image) => (
            <span className="chip image" key={image.preview.slice(-24)}>
              <img src={image.preview} alt="" />
              <button onClick={() => setImages((list) => list.filter((item) => item !== image))} aria-label={`Remove ${image.name}`}><Icon name="close" size={12} /></button>
            </span>
          ))}
        </div>
      )}
      <textarea
        ref={area}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setHistoryIndex(-1);
          if (mobile) {
            e.target.style.height = 'auto';
            e.target.style.height = `${e.target.scrollHeight}px`;
          }
        }}
        onKeyDown={onKeyDown}
        rows={mobile ? 1 : 3}
        placeholder={mobile
          ? mode === 'plan' ? 'Ask a question or describe a change…' : 'Describe what to build…'
          : mode === 'plan' ? 'Describe what you want. The agent will read the code and propose a plan.' : 'Describe the change to build on the working branch.'}
        aria-label="Prompt"
        enterKeyHint="enter"
      />
      {blockedReason && <p className="composer-warning">{blockedReason}</p>}
      {picker && (
        <div className="model-sheet">
          <div className="model-sheet-grid">{pickers}</div>
          <p className="muted small">Saved for this project. Each reply is labelled with the model that wrote it.</p>
        </div>
      )}
      <div className="composer-bar">
        <div className="mode-switch" role="radiogroup" aria-label="Mode">
          {(['plan', 'build'] as Mode[]).map((value) => (
            <button
              key={value}
              role="radio"
              aria-checked={mode === value}
              className={mode === value ? `on ${value}` : ''}
              onClick={() => {
                setMode(value);
                localStorage.setItem('wb.mode', value);
              }}
            >
              {value === 'plan' ? 'Plan' : 'Build'}
            </button>
          ))}
        </div>
        {(
          <button className={`model-chip-btn${picker ? ' on' : ''}`} onClick={() => setPicker(!picker)} aria-expanded={picker} aria-label="Agent, model and effort">
            <Icon name="tune" size={15} />
            <span>{agent === 'claude' ? 'Claude' : 'Codex'}, {current?.name ?? (model || runs.find((item) => item.agent === agent && !item.model && item.modelName)?.modelName || 'default model')}{effort ? `, ${EFFORT_LABEL[effort] ?? effort}` : ''}</span>
          </button>
        )}
        <span className="bar-spacer" />
        <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden onChange={(e) => { void addImages(e.target.files); e.target.value = ''; }} />
        <button className="icon-btn" onClick={() => fileInput.current?.click()} aria-label="Attach images" title="Attach images"><Icon name="image" /></button>
        {(
          <button className={`btn send ${mode}${mobile ? ' round' : ''}`} onClick={() => void send()} disabled={!text.trim() || busy || Boolean(blockedReason) || Boolean(run)} title={run ? 'The agent is working. Stop it from the bar at the top.' : mobile ? undefined : 'Send (Cmd+Enter)'} aria-label={mode === 'plan' ? 'Send as Plan' : 'Send as Build'}>
            {!mobile && (busy ? 'Sending…' : mode === 'plan' ? 'Plan' : 'Build')}
            <Icon name="send" size={mobile ? 18 : 15} />
          </button>
        )}
      </div>
      {agentModels?.error && <p className="composer-warning">{agent === 'claude' ? 'Claude Code' : 'Codex'} models could not be read: {agentModels.error}</p>}
    </div>
  );
}
