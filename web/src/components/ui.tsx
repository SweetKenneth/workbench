import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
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

/** Keeps --kb (keyboard height) current on iOS, where the layout viewport does not shrink. */
export function useKeyboardInset() {
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const update = () => {
      const inset = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      document.documentElement.style.setProperty('--kb', `${Math.round(inset)}px`);
      document.documentElement.style.setProperty('--vvh', `${Math.round(vv.height)}px`);
      document.documentElement.classList.toggle('kb-open', inset > 80);
      // iOS scrolls the layout viewport when a field gains focus; keep the app pinned
      if (window.scrollY !== 0) window.scrollTo(0, 0);
    };
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    update();
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
    };
  }, []);
}

export function Dialog({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    ref.current?.focus();
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`dialog${wide ? ' wide' : ''}`} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={ref}>
        <header className="dialog-head">
          <h2>{title}</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="close" /></button>
        </header>
        <div className="dialog-body">{children}</div>
      </div>
    </div>
  );
}

export interface ApprovalRequest {
  approvalId: string;
  summary: string[];
  phrase: string;
  expiresAt: string;
}

/**
 * Typed confirmation for high-risk actions. The gateway issues the summary and the
 * phrase; the action only runs when the phrase is typed back.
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
  return (
    <Dialog title={title} onClose={onCancel}>
      <ul className="approval-summary">
        {request.summary.map((line) => <li key={line}>{line}</li>)}
      </ul>
      <label className="field">
        <span>Type <code className="phrase">{request.phrase}</code> to confirm</span>
        <input value={typed} onChange={(e) => setTyped(e.target.value)} autoCapitalize="off" autoCorrect="off" spellCheck={false} autoFocus />
      </label>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button className="btn ghost" onClick={onCancel}>Cancel</button>
        <button
          className={`btn ${danger ? 'danger' : 'primary'}`}
          disabled={busy || typed.trim() !== request.phrase}
          onClick={async () => {
            setBusy(true);
            setError('');
            try {
              await onConfirm(typed.trim());
            } catch (err) {
              setError((err as Error).message);
              setBusy(false);
            }
          }}
        >
          {busy ? 'Working…' : actionLabel}
        </button>
      </div>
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
