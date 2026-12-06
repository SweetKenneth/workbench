import { Component, useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { post } from '../api';
import { Icon } from '../icons';

export function useMedia(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const list = window.matchMedia(query);
    const update = () => setMatches(list.matches);
    list.addEventListener('change', update);
    return () => list.removeEventListener('change', update);
  }, [query]);
  return matches;
}

const FIELD = 'input:not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([type="hidden"]), textarea, select, [contenteditable="true"]:not(.cm-content)';

/** Scrolls the focused field to the middle of the visible part of its scroll area, so the keyboard never covers it */
function revealFocused() {
  const el = document.activeElement as HTMLElement | null;
  if (!el || !el.matches(FIELD)) return;
  const visibleBottom = window.visualViewport ? window.visualViewport.offsetTop + window.visualViewport.height : window.innerHeight;
  let parent = el.parentElement;
  while (parent && parent !== document.body) {
    const style = getComputedStyle(parent);
    if (/(auto|scroll)/.test(style.overflowY) && parent.scrollHeight > parent.clientHeight + 1) {
      const box = parent.getBoundingClientRect();
      const top = Math.max(box.top, 0);
      const bottom = Math.min(box.bottom, visibleBottom);
      const rect = el.getBoundingClientRect();
      if (rect.top < top + 12 || rect.bottom > bottom - 12) {
        const centre = top + (bottom - top) / 2;
        parent.scrollTop += rect.top + Math.min(rect.height, bottom - top - 24) / 2 - centre;
      }
      return;
    }
    parent = parent.parentElement;
  }
}

/**
 * Keeps the app inside the part of the screen the iPhone keyboard leaves visible.
 * Sets --vvh (visible height), --vvtop (how far iOS has slid the page) and --kb (keyboard
 * height), toggles .kb-open, and scrolls whichever field has focus into view.
 */
export function useKeyboardInset() {
  useEffect(() => {
    const vv = window.visualViewport;
    const root = document.documentElement;
    let wasOpen = false;
    const update = () => {
      if (!vv) return;
      const inset = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      root.style.setProperty('--kb', `${Math.round(inset)}px`);
      root.style.setProperty('--vvh', `${Math.round(vv.height)}px`);
      root.style.setProperty('--vvtop', `${Math.round(vv.offsetTop)}px`);
      const open = inset > 80;
      root.classList.toggle('kb-open', open);
      if (open && !wasOpen) window.setTimeout(revealFocused, 60);
      wasOpen = open;
    };
    const onFocus = (event: FocusEvent) => {
      if (!(event.target instanceof HTMLElement) || !event.target.matches(FIELD)) return;
      // Once right away for a keyboard that is already up, again after it finishes sliding in
      window.setTimeout(revealFocused, 30);
      window.setTimeout(revealFocused, 380);
    };
    vv?.addEventListener('resize', update);
    vv?.addEventListener('scroll', update);
    document.addEventListener('focusin', onFocus);
    update();
    return () => {
      vv?.removeEventListener('resize', update);
      vv?.removeEventListener('scroll', update);
      document.removeEventListener('focusin', onFocus);
    };
  }, []);
}

/**
 * A dialog drawn on document.body, so no screen it was opened from can clip it, cover it or
 * move it. `footer` stays pinned under the scrolling body, above the keyboard on a phone.
 */
export function Dialog({ title, onClose, children, wide, footer }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean; footer?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    if (!ref.current?.contains(document.activeElement)) ref.current?.focus();
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return createPortal(
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`dialog${wide ? ' wide' : ''}`} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={ref}>
        <header className="dialog-head">
          <h2>{title}</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="close" /></button>
        </header>
        <div className="dialog-body">{children}</div>
        {footer && <div className="dialog-foot">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

export interface ApprovalRequest {
  approvalId: string;
  summary: string[];
  phrase: string;
  expiresAt: string;
}

/** The same loose match the gateway uses: capitals, extra spaces and curly dashes don't matter */
const normalizePhrase = (value: string) => value.normalize('NFKC').replace(/[\u2010-\u2015\u2212]/g, '-').replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * Typed confirmation for high-risk actions. The gateway issues the summary and the
 * phrase; the action only runs when the phrase is typed back. Enter (Go) confirms.
 */
export function ApprovalDialog({
  title,
  request,
  actionLabel,
  danger,
  onCancel,
  onConfirm,
}: {
  title: string;
  request: ApprovalRequest;
  actionLabel: string;
  danger?: boolean;
  onCancel: () => void;
  onConfirm: (typed: string) => Promise<void>;
}) {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const matches = normalizePhrase(typed) === normalizePhrase(request.phrase);
  const formId = `approve-${request.approvalId}`;
  async function submit(event?: FormEvent) {
    event?.preventDefault();
    if (!matches || busy) return;
    setBusy(true);
    setError('');
    try {
      await onConfirm(typed);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }
  return (
    <Dialog
      title={title}
      onClose={onCancel}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onCancel}>Cancel</button>
          <button type="submit" form={formId} className={`btn ${danger ? 'danger' : 'primary'} confirm-btn`} disabled={busy || !matches}>
            {busy ? 'Working…' : matches ? `✓ ${actionLabel}` : actionLabel}
          </button>
        </>
      }
    >
      <form id={formId} onSubmit={(event) => void submit(event)}>
        <ul className="approval-summary">
          {request.summary.map((line) => <li key={line}>{line}</li>)}
        </ul>
        <label className="field">
          <span>Type <code className="phrase">{request.phrase}</code> to confirm</span>
          <input
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            spellCheck={false}
            enterKeyHint="go"
            autoFocus
            className={matches ? 'match' : undefined}
            aria-describedby={`${formId}-hint`}
          />
        </label>
        <p id={`${formId}-hint`} className={`phrase-hint${matches ? ' ok' : ''}`}>
          {matches ? 'Ready. Tap the button or press Go.' : 'Capitals don’t matter.'}
        </p>
        {error && <p className="form-error" role="alert">{error}</p>}
      </form>
    </Dialog>
  );
}

/** Ask the gateway for an approval, show it, then run the confirmed action. */
export function useApproval() {
  const [state, setState] = useState<{ title: string; request: ApprovalRequest; actionLabel: string; danger?: boolean; run: (approvalId: string, typed: string) => Promise<void> } | null>(null);
  const ask = useCallback(async (opts: { title: string; approvalPath: string; approvalBody?: unknown; actionLabel: string; danger?: boolean; run: (approvalId: string, typed: string) => Promise<void> }) => {
    const request = await post<ApprovalRequest>(opts.approvalPath, opts.approvalBody ?? {});
    setState({ title: opts.title, request, actionLabel: opts.actionLabel, danger: opts.danger, run: opts.run });
  }, []);
  const element = state ? (
    <ApprovalDialog
      title={state.title}
      request={state.request}
      actionLabel={state.actionLabel}
      danger={state.danger}
      onCancel={() => setState(null)}
      onConfirm={async (typed) => {
        await state.run(state.request.approvalId, typed);
        setState(null);
      }}
    />
  ) : null;
  return { ask, element };
}

export function Empty({ icon, title, children }: { icon?: Parameters<typeof Icon>[0]['name']; title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      {icon && <Icon name={icon} size={22} />}
      <p className="empty-title">{title}</p>
      {children && <div className="empty-body">{children}</div>}
    </div>
  );
}

export function timeAgo(iso: string | null | undefined): string {
  if (!iso) return '';
  const seconds = Math.max(1, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 36) return `${hours}h ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/** Resizable split handle; reports the new size in px. */
export function Resizer({ onResize, side }: { onResize: (delta: number) => void; side: 'left' | 'right' }) {
  const start = useRef(0);
  return (
    <div
      className="resizer"
      role="separator"
      aria-orientation="vertical"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft') onResize(side === 'left' ? -16 : 16);
        if (e.key === 'ArrowRight') onResize(side === 'left' ? 16 : -16);
      }}
      onPointerDown={(e) => {
        start.current = e.clientX;
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
        document.body.classList.add('resizing');
      }}
      onPointerMove={(e) => {
        if (!(e.target as HTMLElement).hasPointerCapture(e.pointerId)) return;
        const delta = e.clientX - start.current;
        start.current = e.clientX;
        onResize(side === 'left' ? delta : -delta);
      }}
      onPointerUp={(e) => {
        (e.target as HTMLElement).releasePointerCapture(e.pointerId);
        document.body.classList.remove('resizing');
      }}
    />
  );
}

export function usePersistentNumber(key: string, initial: number, min: number, max: number): [number, (delta: number) => void] {
  const [value, setValue] = useState(() => {
    const stored = Number(localStorage.getItem(key));
    return Number.isFinite(stored) && stored >= min && stored <= max ? stored : initial;
  });
  const change = useCallback((delta: number) => {
    setValue((current) => {
      const next = Math.min(max, Math.max(min, current + delta));
      try {
        localStorage.setItem(key, String(next));
      } catch {
        /* private mode */
      }
      return next;
    });
  }, [key, min, max]);
  return [value, change];
}

/** Copies text, falling back to a hidden textarea for browsers that block the async clipboard */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    /* fall back below */
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    area.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export function CopyButton({ text, label = 'Copy', className = '' }: { text: string; label?: string; className?: string }) {
  const [state, setState] = useState<'idle' | 'done' | 'failed'>('idle');
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <button
      type="button"
      className={`copy-btn ${state} ${className}`}
      aria-label={state === 'done' ? 'Copied' : label}
      onClick={async () => {
        const ok = await copyText(text);
        setState(ok ? 'done' : 'failed');
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setState('idle'), 1800);
      }}
    >
      <Icon name={state === 'done' ? 'check' : 'copy'} size={14} />
      <span>{state === 'done' ? 'Copied' : state === 'failed' ? 'Hold to select' : label}</span>
    </button>
  );
}

/**
 * Keeps one broken screen from blanking the whole app: shows what went wrong and a way back.
 * `resetKey` (the screen name) clears the error when you move to another screen.
 */
export class ScreenBoundary extends Component<{ resetKey: string; children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidUpdate(previous: { resetKey: string }) {
    if (previous.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: null });
  }
  componentDidCatch(error: Error) {
    console.error('Screen error:', error);
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="screen-error" role="alert">
        <p className="screen-error-title">⚠️ This screen hit a problem</p>
        <p className="muted small">{this.state.error.message || 'Unknown error'}</p>
        <div className="row-actions">
          <button className="btn primary" onClick={() => this.setState({ error: null })}>Try again</button>
          <button className="btn" onClick={() => window.location.reload()}>Reload the app</button>
        </div>
      </div>
    );
  }
}

/** Ask the shell to open a screen (on a phone) or the matching settings (on a desktop) */
export function navigate(screen: string) {
  window.dispatchEvent(new CustomEvent('wb:navigate', { detail: screen }));
}

/** A failure the agent can't fix by editing code: the owner has to sign in or fix the account */
export const isAccountProblem = (text: string | null | undefined) =>
  /isn't signed in anymore|is signed out|sign in again|account is on hold|needs verifying|billing fix|credentials were refused|not logged in|please run \/login/i.test(text ?? '');
