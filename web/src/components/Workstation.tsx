// The Workstation look's own pieces: the machine's face on its green LCD, the readout beside it,
// the wordmark, chat avatars, and the boot-up opening. The face is an original pixel face on a
// 15 x 11 grid; unlit cells stay faintly visible, the way an LCD looks. Its mood follows what the
// agent is actually doing.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import type { MascotMood } from './Brand';

const W = 15;
const H = 11;
type Cells = Array<[number, number]>;

const span = (row: number, from: number, to: number): Cells => Array.from({ length: to - from + 1 }, (_, i) => [from + i, row]);
const at = (...points: Array<[number, number]>): Cells => points;

const EYES: Record<string, Cells> = {
  open: [...span(2, 3, 4), ...span(3, 3, 4), ...span(4, 3, 4), ...span(2, 10, 11), ...span(3, 10, 11), ...span(4, 10, 11)],
  blink: [...span(4, 3, 4), ...span(4, 10, 11)],
  left: [...span(2, 2, 3), ...span(3, 2, 3), ...span(4, 2, 3), ...span(2, 9, 10), ...span(3, 9, 10), ...span(4, 9, 10)],
  right: [...span(2, 4, 5), ...span(3, 4, 5), ...span(4, 4, 5), ...span(2, 11, 12), ...span(3, 11, 12), ...span(4, 11, 12)],
  up: [...span(1, 4, 5), ...span(2, 4, 5), ...span(3, 4, 5), ...span(1, 11, 12), ...span(2, 11, 12), ...span(3, 11, 12)],
  happy: at([4, 2], [3, 3], [5, 3], [11, 2], [10, 3], [12, 3]),
  worried: [...at([2, 2], [3, 1], [4, 1], [10, 1], [11, 1], [12, 2]), ...span(3, 3, 4), ...span(4, 3, 4), ...span(3, 10, 11), ...span(4, 10, 11)],
};

const MOUTHS: Record<string, Cells> = {
  smile: [...at([3, 7], [11, 7]), ...span(8, 4, 10)],
  flat: span(8, 4, 10),
  open: [...span(7, 5, 9), ...at([4, 8], [10, 8]), ...span(9, 5, 9)],
  small: span(8, 6, 8),
  grin: [...at([2, 7], [12, 7], [3, 8], [11, 8]), ...span(9, 4, 10)],
  frown: [...span(7, 4, 10), ...at([3, 8], [11, 8])],
};

function useReducedMotion() {
  return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}

/** Which eyes and mouth to show for a mood at a given tick (ticks every 120 ms) */
function frameFor(mood: MascotMood, tick: number, talking: boolean): { eyes: string; mouth: string } {
  const blink = tick % 38 === 0 || tick % 38 === 1;
  switch (mood) {
    case 'working':
      return { eyes: Math.floor(tick / 6) % 3 === 0 ? 'left' : Math.floor(tick / 6) % 3 === 1 ? 'right' : blink ? 'blink' : 'open', mouth: talking || tick % 4 < 2 ? 'open' : 'flat' };
    case 'planning':
      return { eyes: blink ? 'blink' : 'up', mouth: 'small' };
    case 'done':
      return { eyes: 'happy', mouth: 'grin' };
    case 'trouble':
      return { eyes: 'worried', mouth: 'frown' };
    default:
      return { eyes: blink ? 'blink' : 'open', mouth: talking ? (tick % 4 < 2 ? 'open' : 'flat') : 'smile' };
  }
}

function faceSvg(lit: Cells, className = '') {
  const on = new Set(lit.map(([x, y]) => `${x},${y}`));
  const cells: ReactElement[] = [];
  const lights: ReactElement[] = [];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const key = `${x},${y}`;
      if (on.has(key)) lights.push(<rect key={key} className="on" x={x + 0.08} y={y + 0.08} width={0.84} height={0.84} rx={0.14} />);
      else cells.push(<rect key={key} className="off" x={x + 0.08} y={y + 0.08} width={0.84} height={0.84} rx={0.14} />);
    }
  }
  return (
    <svg className={`ws-face ${className}`} viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
      <g>{cells}</g>
      <g className="lit">{lights}</g>
    </svg>
  );
}

/** The face, alive: blinks, looks around while working, talks */
export function LcdFace({ mood = 'idle', talking = false }: { mood?: MascotMood; talking?: boolean }) {
  const reduced = useReducedMotion();
  const [tick, setTick] = useState(2);
  useEffect(() => {
    if (reduced) return;
    const timer = window.setInterval(() => setTick((value) => value + 1), 120);
    return () => window.clearInterval(timer);
  }, [reduced]);
  const { eyes, mouth } = frameFor(mood, reduced ? 2 : tick, talking);
  return faceSvg([...EYES[eyes], ...MOUTHS[mouth]], mood === 'trouble' ? 'trouble' : '');
}

const LEVELS = [34, 58, 30, 72, 46, 26, 64, 40, 80, 36, 52, 28, 66, 42];

const TAG: Record<MascotMood, string> = { idle: 'READY', working: 'WORKING', planning: 'PLANNING', done: 'DONE', trouble: 'ERROR' };

function useClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  return now.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/** Home's screen: the face, what it is doing, a live signal meter and the time */
export function LcdReadout({ mood = 'idle', className = '' }: { mood?: MascotMood; className?: string }) {
  const clock = useClock();
  const busy = mood === 'working' || mood === 'planning';
  return (
    <div className={`ws-readout ${mood}${busy ? ' busy' : ''} ${className}`} aria-hidden="true">
      <LcdFace mood={mood} />
      <div className="ws-readout-side">
        <div className="ws-readout-top"><span className="ws-tag">{TAG[mood]}</span><span className="ws-clock">{clock}</span></div>
        <div className="ws-wave">{LEVELS.map((level, index) => <i key={index} style={{ ['--h' as string]: `${level}%` }} />)}</div>
      </div>
    </div>
  );
}

/** The face on its own little screen (sign-in, updates, small spots) */
export function LcdScreen({ mood = 'idle', size = 'md', className = '' }: { mood?: MascotMood; size?: 'sm' | 'md' | 'lg'; className?: string }) {
  return (
    <div className={`mascot ws-screen ${size} ${className}`} aria-hidden="true">
      <LcdFace mood={mood} />
    </div>
  );
}

let avatar: string | null = null;

/** A still image of the face for chat avatars: one image instead of 165 cells per message */
export function lcdAvatarUrl(): string {
  if (avatar) return avatar;
  const lit = new Set([...EYES.open, ...MOUTHS.smile].map(([x, y]) => `${x},${y}`));
  let cells = '';
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const on = lit.has(`${x},${y}`);
      cells += `<rect x="${x + 0.08}" y="${y + 0.08}" width="0.84" height="0.84" rx="0.14" fill="${on ? '#b7ff9e' : 'rgba(183,255,158,0.08)'}"/>`;
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-2 -4 19 19"><rect x="-2" y="-4" width="19" height="19" rx="3.2" fill="#121a15"/>${cells}</svg>`;
  avatar = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
  return avatar;
}

export function WsWordmark({ size = 'md' }: { size?: 'sm' | 'md' | 'lg' }) {
  return (
    <span className={`ws-wordmark ${size}`}>
      <span className="ws-mark" aria-hidden="true"><i /></span>
      <b>Command Handler</b>
    </span>
  );
}

/* ------------------------------------------------------------------ boot-up */

const LENGTH_MS = 8000;

/** The opening: the screen's backlight flickers on, it boots, the face draws itself in, says hi,
    and the wordmark appears under the monitor. Tap to skip. Its two checks are about the screen
    and loading this page, which are true by the time they show; it claims nothing else. */
export function BootSplash({ onDone }: { onDone: () => void }) {
  const [leaving, setLeaving] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const finished = useRef(false);
  const reduced = useReducedMotion();

  const finish = useCallback(() => {
    if (finished.current) return;
    finished.current = true;
    setLeaving(true);
    window.setTimeout(onDone, 450);
  }, [onDone]);

  useEffect(() => {
    const started = performance.now();
    const tick = window.setInterval(() => setElapsed(reduced ? LENGTH_MS : performance.now() - started), 100);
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

  const mood: MascotMood = elapsed > 6200 ? 'done' : 'idle';
  const talking = elapsed > 5300 && elapsed < 6200;
  const lines = useMemo(() => [
    { text: 'COMMAND HANDLER', cls: 'big', at: 1300 },
    { text: 'v22.1   KESJr Collective', cls: 'dim', at: 1650 },
    { text: 'Warming up the screen ..... ', cls: '', at: 2050, ok: 2650 },
    { text: 'Loading the app ........... ', cls: '', at: 2800, ok: 3450 },
  ], []);

  return (
    <div className={`ws-boot${leaving ? ' leaving' : ''}`} onClick={finish} role="button" tabIndex={0} aria-label="Command Handler is starting. Tap to skip.">
      <div className="ws-monitor" aria-hidden="true">
        <div className="ws-glass">
          <div className="ws-backlight" />
          <div className="ws-boot-text">
            {lines.map((line) => (
              <span key={line.text} className={`ws-line ${line.cls}`} style={{ animationDelay: `${line.at}ms` }}>
                {line.text}{line.ok && elapsed >= line.ok ? <span className="ok">OK</span> : null}
              </span>
            ))}
          </div>
          <div className="ws-boot-face">
            <LcdFace mood={mood} talking={talking} />
            <span className="ws-hello">HI, KENNETH</span>
          </div>
        </div>
        <div className="ws-chin">
          <span className="ws-badge">KESJr</span>
          <span className="ws-knobs"><i /><i /><span className="ws-power" /></span>
        </div>
      </div>
      <div className="ws-boot-foot">
        <WsWordmark size="lg" />
        <span className="ws-skip">Tap to skip</span>
      </div>
    </div>
  );
}
