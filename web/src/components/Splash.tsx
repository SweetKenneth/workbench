import { useCallback, useEffect, useRef, useState } from 'react';
import { getTheme } from '../theme';

/* Kenneth's opening: an 8 second pop-art dream. Dusk desert sky, a halftone sun, paint melting
   down from the top, a POW burst with KESJr, the mascot rising out of the horizon to say hello,
   and the name dropping in letter by letter. Tap anywhere to skip. Plays once per app launch. */

const KEY_OFF = 'wb.splash';
const KEY_SEEN = 'wb.splashSeen';
const LENGTH_MS = 8000;

export function splashEnabled(): boolean {
  try {
    return localStorage.getItem(KEY_OFF) !== 'off';
  } catch {
    return true;
  }
}

export function setSplashEnabled(on: boolean) {
  try {
    if (on) localStorage.removeItem(KEY_OFF);
    else localStorage.setItem(KEY_OFF, 'off');
  } catch {
    /* private browsing: nothing to remember */
  }
}

/** Once per launch: a fresh open of the home-screen app starts a new session */
export function shouldShowSplash(): boolean {
  if (!splashEnabled()) return false;
  try {
    if (sessionStorage.getItem(KEY_SEEN)) return false;
    sessionStorage.setItem(KEY_SEEN, '1');
  } catch {
    /* show it anyway */
  }
  return true;
}

const TITLE = 'COMMAND HANDLER';

export function Splash({ onDone }: { onDone: () => void }) {
  return getTheme() === 'dot' ? <DotSplash onDone={onDone} /> : <PopSplash onDone={onDone} />;
}

/* The dot-matrix opening: a sheet feeds down out of the printer and prints itself: the job
   header, COMMAND HANDLER in 9-pin letters, a checklist that ticks off, a block progress bar,
   then Kenneth's neon signature under a crown. The checklist names printer steps, not system
   checks, because it plays before sign-in and claims nothing it hasn't tested. */
const CHECKS: Array<{ label: string; state: string; at: number }> = [
  { label: 'PAPER LOADED', state: 'OK', at: 1500 },
  { label: 'RIBBON INKED', state: 'OK', at: 2400 },
  { label: 'PRINT HEAD ALIGNED', state: 'OK', at: 3300 },
  { label: 'LOADING WORKSPACE', state: 'READY', at: 6400 },
];

function DotSplash({ onDone }: { onDone: () => void }) {
  const [leaving, setLeaving] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const finished = useRef(false);
  const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

  const finish = useCallback(() => {
    if (finished.current) return;
    finished.current = true;
    setLeaving(true);
    window.setTimeout(onDone, 450);
  }, [onDone]);

  useEffect(() => {
    const started = performance.now();
    const tick = window.setInterval(() => setElapsed(reduced ? LENGTH_MS : performance.now() - started), 120);
    const timer = window.setTimeout(finish, reduced ? 2500 : LENGTH_MS - 450);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' || event.key === 'Enter' || event.key === ' ') finish();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.clearInterval(tick);
      window.clearTimeout(timer);
      window.removeEventListener('keydown', onKey);
    };
  }, [finish, reduced]);

  const pct = Math.min(100, Math.round((Math.max(0, elapsed - 1100) / 5600) * 100));
  const blocks = Math.round(pct / 5);
  const done = pct >= 100;
  const meta = [
    ['COMMAND HANDLER v22.1', 'KENNETH E. SWEET JR.'],
    ['PRINT JOB: WORKSPACE.md', 'KESJR.COM | ABILENE, TX'],
    ['MODE: DOT-MATRIX 9PIN >>>>', 'P.001/001'],
  ];

  return (
    <div className={`dm-splash${leaving ? ' leaving' : ''}`} onClick={finish} role="button" tabIndex={0} aria-label="Command Handler is starting. Tap to skip.">
      <div className="dm-sheet">
        <div className="dm-meta" aria-hidden="true">
          {meta.flat().map((text, index) => (
            <span key={text} className="dm-line" style={{ animationDelay: `${900 + Math.floor(index / 2) * 260}ms` }}>{text}</span>
          ))}
        </div>
        <div className="dm-brand">
          <h1 aria-label="Command Handler">
            <span style={{ animationDelay: '1700ms' }} aria-hidden="true">COMMAND</span>
            <span style={{ animationDelay: '2500ms' }} aria-hidden="true">HANDLER<sup>™</sup></span>
          </h1>
          <p className="dm-line" style={{ animationDelay: '3300ms' }}>SOFTWARE ENGINEERING CONTROL SYSTEM</p>
        </div>
        <div className="dm-portrait" aria-hidden="true"><img src="/brand/mascot.webp" alt="" /></div>
        <div className={`dm-status${done ? ' done' : ''}`} aria-live="polite">{done ? 'READY' : 'INITIALIZING...'}</div>
        <ul className="dm-checks" aria-hidden="true">
          {CHECKS.map((check) => (
            <li key={check.label} className={elapsed >= check.at ? 'on' : ''}>
              <span className="dm-box" />
              <span className="dm-leader">{check.label}</span>
              <span className="dm-state">{elapsed >= check.at ? check.state : '...'}</span>
            </li>
          ))}
        </ul>
        <div className="dm-bar" aria-hidden="true">
          <div className="dm-blocks">{Array.from({ length: 20 }, (_, index) => <i key={index} className={index < blocks ? 'on' : ''} />)}</div>
          <span className="dm-pct">{pct}%</span>
        </div>
        <div className="dm-sign">
          <svg className="dm-crown" viewBox="0 0 34 22" aria-hidden="true"><path d="M2 20 L4 6 L11 13 L17 2 L23 13 L30 6 L32 20 Z" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinejoin="round" /></svg>
          <span className="dm-script">Kenneth E. Sweet Jr</span>
          <small>A KESJR COLLECTIVE PROJECT</small>
        </div>
        <div className="dm-foot">
          <span className="dm-barcode" aria-hidden="true" />
          <span className="dm-skip">TAP TO SKIP</span>
          <span aria-hidden="true">KESJR.COM</span>
        </div>
      </div>
    </div>
  );
}

function PopSplash({ onDone }: { onDone: () => void }) {
  const [leaving, setLeaving] = useState(false);
  const finished = useRef(false);
  const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

  const finish = useCallback(() => {
    if (finished.current) return;
    finished.current = true;
    setLeaving(true);
    window.setTimeout(onDone, 420);
  }, [onDone]);

  useEffect(() => {
    const timer = window.setTimeout(finish, reduced ? 2500 : LENGTH_MS - 420);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' || event.key === 'Enter' || event.key === ' ') finish();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('keydown', onKey);
    };
  }, [finish, reduced]);

  return (
    <div
      className={`splash${leaving ? ' leaving' : ''}${reduced ? ' still' : ''}`}
      onClick={finish}
      role="button"
      tabIndex={0}
      aria-label="Command Handler is starting. Tap to skip."
    >
      <div className="splash-sky" aria-hidden="true" />
      <div className="splash-sun" aria-hidden="true" />
      <div className="splash-ground" aria-hidden="true">
        <span className="splash-shadow one" />
        <span className="splash-shadow two" />
      </div>

      <svg className="splash-drips" viewBox="0 0 400 120" preserveAspectRatio="none" aria-hidden="true">
        <path d="M0 0H400V22C392 22 390 70 382 70S372 24 362 24 350 96 340 96 330 30 318 30 306 52 296 52 286 26 274 26 262 108 250 108 238 28 226 28 214 60 204 60 194 24 182 24 170 84 158 84 146 30 134 30 122 46 112 46 102 22 90 22 78 100 66 100 54 30 42 30 30 64 20 64 10 22 0 22Z" />
      </svg>

      <div className="splash-burst" aria-hidden="true">
        <svg viewBox="0 0 200 200">
          <polygon points="100,4 118,58 172,26 146,80 198,96 146,116 176,170 118,142 100,196 82,142 24,170 54,116 2,96 54,80 28,26 82,58" />
        </svg>
        <span>KESJ<small>r</small></span>
      </div>

      <div className="splash-hero">
        <div className="splash-balloon">Ready when you are, Kenneth.</div>
        <img className="splash-mascot" src="/brand/mascot.webp" alt="" />
      </div>

      <h1 className="splash-title" aria-label="Command Handler">
        {TITLE.split('').map((letter, index) => (
          <span key={index} style={{ animationDelay: `${4000 + index * 85}ms, ${5900 + index * 55}ms` }} aria-hidden="true">
            {letter === ' ' ? ' ' : letter}
          </span>
        ))}
      </h1>
      <p className="splash-tag">A KESJr Collective Project</p>

      <div className="splash-progress" aria-hidden="true"><i /></div>
      <span className="splash-skip">Tap to skip</span>
    </div>
  );
}
