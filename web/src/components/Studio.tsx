// Image Studio: describe an image, get it from Cloudflare Workers AI (FLUX.1 [schnell], free
// daily allowance on the owner's own account), and save the one you like into the project.
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { del, get, post, put } from '../api';
import { useWorkspace } from '../store';
import { Icon } from '../icons';
import { Mascot } from './Brand';
import { CopyButton, Dialog, timeAgo } from './ui';

interface StudioImage {
  id: string;
  prompt: string;
  steps: number;
  bytes: number;
  createdAt: string;
  savedTo: string | null;
}

const STYLES = [
  { label: '📷 Photo', hint: 'professional photograph, natural light, sharp focus' },
  { label: '🎨 Illustration', hint: 'clean modern digital illustration, vibrant colors' },
  { label: '🧊 3D render', hint: 'glossy 3D render, soft studio lighting' },
  { label: '✨ Neon', hint: 'neon glow, dark background, cyan magenta and violet light' },
  { label: '🔷 Icon', hint: 'simple flat app icon, centered, plain background' },
  { label: '🌄 Hero banner', hint: 'wide website hero banner, space for headline text on the left' },
];

function slug(text: string) {
  return text.toLowerCase().replace(/[^a-z0-9\s-]/g, '').split(/\s+/).filter(Boolean).slice(0, 4).join('-').slice(0, 40) || 'image';
}

export function Studio() {
  const { projectId, project, refreshStatus, notify, run } = useWorkspace();
  const [images, setImages] = useState<StudioImage[]>([]);
  const [connected, setConnected] = useState<boolean | null>(null);
  const [prompt, setPrompt] = useState('');
  const [style, setStyle] = useState<number | null>(null);
  const [detailed, setDetailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<StudioImage | null>(null);

  const load = useCallback(async () => {
    if (!projectId) return;
    try {
      const result = await get(`/api/v1/projects/${projectId}/images`);
      setImages(result.images ?? []);
      setConnected(Boolean(result.connection?.set));
    } catch (error) {
      notify((error as Error).message, 'error');
    }
  }, [projectId, notify]);
  useEffect(() => { void load(); }, [load]);

  async function create(event?: FormEvent) {
    event?.preventDefault();
    if (!projectId || !prompt.trim() || busy) return;
    setBusy(true);
    try {
      const full = style === null ? prompt.trim() : `${prompt.trim()}. ${STYLES[style].hint}`;
      const { image } = await post(`/api/v1/projects/${projectId}/images`, { prompt: full, steps: detailed ? 8 : 4 });
      setImages((list) => [image, ...list]);
      setOpen(image);
    } catch (error) {
      notify((error as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  if (!project) return null;
  if (connected === false) return <ConnectCloudflare onConnected={async () => { await refreshStatus(); await load(); }} />;

  return (
    <div className="studio">
      <form className="studio-compose" onSubmit={(event) => void create(event)}>
        <textarea
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          rows={3}
          maxLength={1800}
          placeholder="Describe the image. For example: a friendly robot mascot waving, holding a glowing laptop"
          aria-label="Describe the image"
        />
        <div className="style-chips" role="radiogroup" aria-label="Style">
          {STYLES.map((item, index) => (
            <button key={item.label} type="button" role="radio" aria-checked={style === index} className={`style-chip${style === index ? ' on' : ''}`} onClick={() => setStyle(style === index ? null : index)}>
              {item.label}
            </button>
          ))}
        </div>
        <div className="studio-bar">
          <div className="segmented small" role="radiogroup" aria-label="Quality">
            <button type="button" role="radio" aria-checked={!detailed} className={!detailed ? 'on' : ''} onClick={() => setDetailed(false)}>⚡ Fast</button>
            <button type="button" role="radio" aria-checked={detailed} className={detailed ? 'on' : ''} onClick={() => setDetailed(true)}>💎 Detailed</button>
          </div>
          <span className="bar-spacer" />
          <button className="btn primary" type="submit" disabled={!prompt.trim() || busy}>
            {busy ? 'Creating…' : <><Icon name="sparkle" size={15} /> Create</>}
          </button>
        </div>
      </form>

      {busy && (
        <div className="studio-working">
          <Mascot mood="working" size="sm" emote="🎨" />
          <div>
            <p className="dock-now">🎨 Painting your image…</p>
            <p className="muted small">Usually 5 to 20 seconds.</p>
          </div>
        </div>
      )}

      {images.length === 0 && !busy ? (
        <p className="muted small studio-empty">Your images show up here. Each one uses a little of the free daily Cloudflare allowance; detailed images use about twice as much.</p>
      ) : (
        <div className="gallery">
          {images.map((image) => (
            <button key={image.id} className="tile" onClick={() => setOpen(image)} aria-label={image.prompt}>
              <img src={`/api/v1/projects/${projectId}/images/${image.id}`} alt="" loading="lazy" />
              {image.savedTo && <span className="tile-saved">✓ In project</span>}
            </button>
          ))}
        </div>
      )}

      {open && (
        <ImageSheet
          image={open}
          projectId={projectId!}
          agentBusy={Boolean(run)}
          onClose={() => setOpen(null)}
          onChanged={(changed) => { setImages((list) => list.map((item) => (item.id === changed.id ? changed : item))); setOpen(changed); }}
          onDeleted={(id) => { setImages((list) => list.filter((item) => item.id !== id)); setOpen(null); }}
        />
      )}
    </div>
  );
}

function ImageSheet({ image, projectId, agentBusy, onClose, onChanged, onDeleted }: { image: StudioImage; projectId: string; agentBusy: boolean; onClose: () => void; onChanged: (image: StudioImage) => void; onDeleted: (id: string) => void }) {
  const { notify, refreshGit } = useWorkspace();
  const [target, setTarget] = useState(image.savedTo ?? `public/images/${slug(image.prompt)}.jpg`);
  const [exists, setExists] = useState(false);
  const [saving, setSaving] = useState(false);

  async function save(overwrite = false) {
    setSaving(true);
    try {
      const result = await post(`/api/v1/projects/${projectId}/images/${image.id}/save`, { path: target, overwrite });
      setExists(false);
      onChanged({ ...image, savedTo: result.path });
      notify(`Saved to ${result.path}${result.commit ? ' and committed' : ''}`, 'success');
      await refreshGit();
    } catch (error) {
      const message = (error as Error).message;
      if (/already exists/.test(message)) setExists(true);
      else notify(message, 'error');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      title="Your image"
      onClose={onClose}
      wide
      footer={
        <>
          <button type="button" className="btn ghost" onClick={async () => { if (!window.confirm('Delete this image?')) return; await del(`/api/v1/projects/${projectId}/images/${image.id}`).catch(() => undefined); onDeleted(image.id); }}>Delete</button>
          {exists
            ? <button type="button" className="btn danger" disabled={saving || agentBusy} onClick={() => void save(true)}>Replace the file</button>
            : <button type="button" className="btn primary" disabled={saving || agentBusy || !target.trim()} onClick={() => void save()}>{saving ? 'Saving…' : image.savedTo === target ? '✓ Saved' : 'Save to project'}</button>}
        </>
      }
    >
      <img className="sheet-image" src={`/api/v1/projects/${projectId}/images/${image.id}`} alt={image.prompt} />
      <p className="small sheet-prompt">{image.prompt}</p>
      <div className="row-actions">
        <CopyButton text={image.prompt} label="Copy description" />
        <a className="copy-btn" href={`/api/v1/projects/${projectId}/images/${image.id}`} download={`${slug(image.prompt)}.jpg`}><Icon name="save" size={14} /><span>Download</span></a>
        <span className="muted small">{timeAgo(image.createdAt)}, {image.steps === 8 ? 'detailed' : 'fast'}</span>
      </div>
      <label className="field">
        <span>Save into the project as</span>
        <input value={target} onChange={(e) => { setTarget(e.target.value); setExists(false); }} autoCapitalize="off" autoCorrect="off" spellCheck={false} />
      </label>
      {exists && <p className="form-error">That file already exists. Replace it, or change the name.</p>}
      {agentBusy && <p className="muted small">An agent is running. Save after it finishes.</p>}
      {image.savedTo && <p className="phrase-hint ok">In your project at {image.savedTo}. Ask the agent to use it, for example: “Use {image.savedTo} as the hero image.”</p>}
    </Dialog>
  );
}

function ConnectCloudflare({ onConnected }: { onConnected: () => Promise<void> }) {
  const { notify } = useWorkspace(); // success toast
  const [account, setAccount] = useState('');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [reveal, setReveal] = useState(false);
  return (
    <div className="studio">
      <section className="setting-card studio-connect">
        <div className="studio-connect-head">
          <Mascot mood="planning" size="sm" emote="🎨" />
          <div>
            <h2 className="screen-sub">Make images for free</h2>
            <p className="muted small">The Image Studio uses your own free Cloudflare account, which includes a daily allowance of image generation. No credit card.</p>
          </div>
        </div>
        <ol className="fs-steps">
          <li><strong>Make a free account</strong><p className="small">Sign up at dash.cloudflare.com.</p></li>
          <li><strong>Copy your Account ID</strong><p className="small">In the dashboard, open AI, then Workers AI. The 32-character Account ID is shown there (also on the account home page).</p></li>
          <li><strong>Make an API token</strong><p className="small">My Profile, API Tokens, Create Token, then the Workers AI template. After you create it, Cloudflare shows the token once with a Copy button. It starts with cfut_. If you copy the test command under it instead, that's fine too, the token is picked out of it.</p></li>
        </ol>
        <form
          className="form-grid"
          onSubmit={async (event) => {
            event.preventDefault();
            setBusy(true);
            setProblem('');
            try {
              await put('/api/v1/settings/connections/cloudflare', { accountId: account.trim(), token: token.trim() });
              notify('Cloudflare connected. Time to make something.', 'success');
              setToken('');
              await onConnected();
            } catch (error) {
              setProblem((error as Error).message || 'Connecting failed for an unknown reason.');
            } finally {
              setBusy(false);
            }
          }}
        >
          <label className="field"><span>Account ID</span><input value={account} onChange={(e) => { setAccount(e.target.value); setProblem(''); }} autoCapitalize="off" autoCorrect="off" spellCheck={false} placeholder="32 letters and numbers" /></label>
          <label className="field"><span>API token</span>
            <span className="input-with-btn">
              <input type={reveal ? 'text' : 'password'} value={token} onChange={(e) => { setToken(e.target.value); setProblem(''); }} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} placeholder="Paste the token" />
              <button type="button" className="btn ghost small" onClick={() => setReveal(!reveal)} aria-pressed={reveal}>{reveal ? 'Hide' : 'Show'}</button>
            </span>
          </label>
          {problem && <div className="form-error" role="alert"><strong>Couldn't connect.</strong> {problem}</div>}
          <div className="row-actions"><button className="btn primary" type="submit" disabled={busy || !account.trim() || !token.trim()}>{busy ? 'Checking…' : 'Connect Cloudflare'}</button></div>
          <p className="muted small">The token is checked with Cloudflare, then stored encrypted on your server. It never comes back to this phone.</p>
        </form>
      </section>
    </div>
  );
}
