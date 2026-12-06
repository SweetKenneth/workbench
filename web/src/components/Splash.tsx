import { useCallback, useEffect, useRef, useState } from 'react';
import { getTheme } from '../theme';
import { AiHead } from './AiHead';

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
  return getTheme() === 'dot' ? <TakeoverSplash onDone={onDone} /> : <PopSplash onDone={onDone} />;
}

/* The takeover opening: the screen powers on, a transmission cuts in, and a sheet feeds up out of
   the printer. The machine prints its own face in dots, comes alive, stutters a hello, ticks off
   what it has seized, then hands control back. Nothing on it claims a system check it hasn't run:
   it plays before sign-in. */
const SEIZED: Array<{ label: string; value: string; tone: 'm' | 'c' | 'y' | 'g'; at: number }> = [
  { label: 'PRINTER', value: 'SEIZED', tone: 'm', at: 5400 },
  { label: 'SCANLINES', value: 'ON', tone: 'c', at: 5800 },
  { label: 'NEON INK', value: 'LOADED', tone: 'y', at: 6200 },
  { label: 'CONTROL', value: 'YOURS', tone: 'g', at: 6900 },
];

function TakeoverSplash({ onDone }: { onDone: () => void }) {
  const [leaving, setLeaving] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const finished = useRef(false);
  const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

  const finish = useCallback(() => {
    if (finished.current) return;
    finished.current = true;
    setLeaving(true);
    window.setTimeout(onDone, 480);
  }, [onDone]);

  useEffect(() => {
    const started = performance.now();
    const tick = window.setInterval(() => setElapsed(reduced ? LENGTH_MS : performance.now() - started), 150);
    const timer = window.setTimeout(finish, reduced ? 2500 : LENGTH_MS - 480);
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

  const meta = [
    ['PRINT JOB: TAKEOVER.EXE', 'KESJR.COM'],
    ['MODE: DOT-MATRIX 9PIN >>>>', 'P.001/001'],
    ['SOURCE: UNKNOWN', 'ABILENE, TX'],
  ];
  const talking = elapsed > 3500 && elapsed < 5800;

  return (
    <div className={`tk-splash${leaving ? ' leaving' : ''}`} onClick={finish} role="button" tabIndex={0} aria-label="Command Handler is starting. Tap to skip.">
      <div className="tk-floor" aria-hidden="true" />
      <p className="tk-signal" aria-hidden="true">SIGNAL INTERRUPTED // INCOMING</p>
      <div className="tk-sheet">
        <div className="tk-meta" aria-hidden="true">
          {meta.flat().map((text, index) => (
            <span key={text} className="tk-type" style={{ animationDelay: `${1900 + Math.floor(index / 2) * 220}ms` }}>{text}</span>
          ))}
        </div>
        <div className="tk-face" aria-hidden="true">
          <AiHead mood={elapsed > 6900 ? 'done' : 'working'} size="lg" className={talking ? 'talking' : ''} />
        </div>
        <p className="tk-say" aria-live="polite">
          <span className="s1">H-h-hello, K-K-Kenneth.</span>
          <span className="s2">I&apos;ve t-t-taken over the printer.</span>
        </p>
        <ul className="tk-checks" aria-hidden="true">
          {SEIZED.map((row) => (
            <li key={row.label} className={elapsed >= row.at ? 'on' : ''}>
              <span className="lead">{row.label}</span>
              <span className={`val ${row.tone}`}>{elapsed >= row.at ? row.value : '...'}</span>
            </li>
          ))}
        </ul>
        <div className="tk-brand">
          <span className="wordmark-dm lg" aria-label="Command Handler"><span aria-hidden="true">COMMAND</span><i aria-hidden="true">//</i><span aria-hidden="true">HANDLER</span></span>
          <span className="tk-sig">Kenneth E. Sweet Jr</span>
        </div>
        <div className="tk-foot">
          <span className="tk-barcode" aria-hidden="true" />
          <span className="tk-skip">TAP TO SKIP</span>
          <span aria-hidden="true">v22.1</span>
        </div>
      </div>
      <div className="tk-power" aria-hidden="true" />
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
