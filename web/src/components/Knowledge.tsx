import { useEffect, useRef, useState } from 'react';
import { del, get, post, put } from '../api';
import { useWorkspace } from '../store';
import { Icon } from '../icons';
import type { SkillInfo } from '../types';
import { Dialog, timeAgo } from './ui';

/* What the agent knows before it starts: your rules for every project, this project's rules,
   the repository's own rule file, the stack playbook, and skills (Lovable exports them as .zip). */

const MAX = 10_000;

function Counter({ value }: { value: string }) {
  const n = value.length;
  return <span className={`char-count${n > MAX ? ' over' : n > MAX * 0.9 ? ' near' : ''}`}>{n.toLocaleString()} / {MAX.toLocaleString()}</span>;
}

export function WorkspaceInstructionsCard() {
  const { notify } = useWorkspace();
  const [text, setText] = useState<string | null>(null);
  const [saved, setSaved] = useState('');
  useEffect(() => {
    get('/api/v1/settings/instructions').then((result) => { setText(result.text); setSaved(result.text); }).catch(() => setText(''));
  }, []);
  if (text === null) return null;
  const dirty = text.trim() !== saved.trim();
  return (
    <section className="setting-card">
      <div className="setting-head"><strong>📋 Your rules for every project</strong><Counter value={text} /></div>
      <p className="muted small">Like Lovable's workspace instructions. The agent reads these at the start of each session, in every project. Short bullet points work best.</p>
      <textarea
        className="instructions-box"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={'- Use plain English in the UI, no jargon\n- Brand colours: #0B1020 background, #7C3AED accent\n- Every page works on an iPhone first'}
        rows={6}
        aria-label="Rules for every project"
      />
      <div className="row-actions">
        <button className="btn primary small" disabled={!dirty || text.length > MAX} onClick={async () => {
          try {
            const result = await put('/api/v1/settings/instructions', { text });
            setText(result.text);
            setSaved(result.text);
            notify('Saved. The agent uses these from its next session.', 'success');
          } catch (error) {
            notify((error as Error).message, 'error');
          }
        }}>Save</button>
        {dirty && <button className="btn ghost small" onClick={() => setText(saved)}>Undo changes</button>}
      </div>
    </section>
  );
}

interface Knowledge {
  instructions: string;
  repoFile: string | null;
  repoFilePreview: string;
  playbook: { id: string; name: string; text: string } | null;
  workspace: boolean;
}

export function ProjectInstructionsCard() {
  const { projectId, project, notify } = useWorkspace();
  const [data, setData] = useState<Knowledge | null>(null);
  const [text, setText] = useState('');
  const [showPlaybook, setShowPlaybook] = useState(false);
  useEffect(() => {
    if (!projectId) return;
    get(`/api/v1/projects/${projectId}/knowledge`).then((result: Knowledge) => { setData(result); setText(result.instructions); }).catch(() => setData(null));
  }, [projectId]);
  if (!project || !data) return null;
  const dirty = text.trim() !== data.instructions.trim();
  return (
    <section className="setting-card">
      <div className="setting-head"><strong>🧠 Rules for {project.name}</strong><Counter value={text} /></div>
      <p className="muted small">What this app is, who it's for, key tables, design rules, things to never touch. You can paste your Lovable project instructions here.</p>
      <textarea
        className="instructions-box"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={'What it is: a domain marketplace for investors\nKey tables: domains, offers, users\nNever change: the pricing logic in src/lib/appraise.ts'}
        rows={7}
        aria-label="Rules for this project"
      />
      <div className="row-actions">
        <button className="btn primary small" disabled={!dirty || text.length > MAX} onClick={async () => {
          try {
            await put(`/api/v1/projects/${projectId}/knowledge`, { instructions: text });
            setData({ ...data, instructions: text.trim() });
            notify('Saved for this project.', 'success');
          } catch (error) {
            notify((error as Error).message, 'error');
          }
        }}>Save</button>
        {dirty && <button className="btn ghost small" onClick={() => setText(data.instructions)}>Undo changes</button>}
      </div>
      <div className="knowledge-sources">
        <p className="small"><span className="pill ok">Also read</span> {data.repoFile ? <>The repository's <code>{data.repoFile}</code>{data.repoFile === 'AGENTS.md' ? ' (Lovable keeps its learned rules here)' : ''}</> : 'No CLAUDE.md or AGENTS.md in this repository'}</p>
        {data.playbook && (
          <p className="small">
            <span className="pill ok">Playbook</span> {data.playbook.name}{' '}
            <button className="link" onClick={() => setShowPlaybook(!showPlaybook)}>{showPlaybook ? 'Hide' : 'Show'}</button>
          </p>
        )}
        {showPlaybook && data.playbook && <pre className="playbook-text">{data.playbook.text}</pre>}
        {data.workspace && <p className="small"><span className="pill ok">Plus</span> your rules for every project</p>}
      </div>
    </section>
  );
}

function readFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(new Error('Could not read the file'));
    reader.readAsDataURL(file);
  });
}

export function SkillsCard() {
  const { notify } = useWorkspace();
  const [skills, setSkills] = useState<SkillInfo[] | null>(null);
  const [paste, setPaste] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [replace, setReplace] = useState<{ kind: 'zip' | 'markdown'; payload: string; name: string } | null>(null);
  const [viewing, setViewing] = useState<{ name: string; markdown: string } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    get('/api/v1/skills').then((result) => setSkills(result.skills)).catch(() => setSkills([]));
  }, []);

  const install = async (kind: 'zip' | 'markdown', payload: string, again = false) => {
    setBusy(true);
    try {
      const result = await post('/api/v1/skills', { [kind]: payload, replace: again });
      setSkills(result.skills);
      setPaste(null);
      setReplace(null);
      notify(`Installed the ${result.skill.name} skill. The agent can use it from the next request.`, 'success');
    } catch (error) {
      const message = (error as Error).message;
      const exists = /already installed/.exec(message);
      if (exists && !again) setReplace({ kind, payload, name: /"([^"]+)"/.exec(message)?.[1] ?? 'this skill' });
      else notify(message, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="setting-card">
      <div className="setting-head"><strong>🧩 Skills</strong><span className="muted small">{skills ? `${skills.length} installed` : ''}</span></div>
      <p className="muted small">Playbooks the agent uses when a request matches them, in every project. Lovable can download your workspace skills as .zip files (Settings, Skills), and they install here as they are.</p>
      {skills?.length ? (
        <ul className="skill-list">
          {skills.map((skill) => (
            <li key={skill.name}>
              <button className="skill-main" onClick={async () => setViewing(await get(`/api/v1/skills/${skill.name}`))}>
                <span className="skill-name">{skill.name}</span>
                <span className="skill-desc">{skill.description}</span>
                <span className="muted small">{skill.files} {skill.files === 1 ? 'file' : 'files'}, updated {timeAgo(skill.updatedAt)}</span>
              </button>
              <button className="icon-btn" aria-label={`Remove ${skill.name}`} onClick={async () => {
                try {
                  const result = await del(`/api/v1/skills/${skill.name}`);
                  setSkills(result.skills);
                  notify(`Removed ${skill.name}`, 'info');
                } catch (error) {
                  notify((error as Error).message, 'error');
                }
              }}><Icon name="trash" size={16} /></button>
            </li>
          ))}
        </ul>
      ) : skills ? <p className="small">No skills yet.</p> : null}

      {replace && (
        <div className="sync-alert">
          <p><strong>{replace.name} is already installed.</strong> Replace it with this one?</p>
          <div className="row-actions">
            <button className="btn primary small" disabled={busy} onClick={() => void install(replace.kind, replace.payload, true)}>Replace</button>
            <button className="btn ghost small" onClick={() => setReplace(null)}>Keep the old one</button>
          </div>
        </div>
      )}

      {paste !== null ? (
        <>
          <textarea className="instructions-box mono" rows={8} value={paste} onChange={(e) => setPaste(e.target.value)} aria-label="SKILL.md" placeholder={'---\nname: seo-review\ndescription: Use when reviewing a page for search engines.\n---\n\nCheck the title, meta description and headings…'} />
          <div className="row-actions">
            <button className="btn primary small" disabled={busy || !paste.trim()} onClick={() => void install('markdown', paste)}>Install</button>
            <button className="btn ghost small" onClick={() => setPaste(null)}>Cancel</button>
          </div>
        </>
      ) : (
        <div className="row-actions">
          <input ref={fileInput} type="file" accept=".zip,.skill,application/zip" hidden onChange={async (e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (!file) return;
            if (file.size > 50 * 1024 * 1024) { notify('Skill archives can be up to 50 MB.', 'error'); return; }
            void install('zip', await readFile(file));
          }} />
          <button className="btn small" disabled={busy} onClick={() => fileInput.current?.click()}><Icon name="upload" size={14} /> {busy ? 'Installing…' : 'Add a .zip'}</button>
          <button className="btn ghost small" onClick={() => setPaste('')}>Paste SKILL.md</button>
        </div>
      )}

      {viewing && (
        <Dialog title={viewing.name} onClose={() => setViewing(null)} wide>
          <pre className="playbook-text">{viewing.markdown}</pre>
        </Dialog>
      )}
    </section>
  );
}
