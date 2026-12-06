// The takeover theme's persona: an original halftone bust printed in dots, the way a 9-pin printer
// would render a face, but alive. Phosphor dots with cyan and magenta ghost copies (a misregistered
// ribbon, or a signal bleeding through), eyes in a visor slit that blink, scan and look up, a mouth
// that moves while the agent works, a wireframe backdrop that turns behind it, and every few
// seconds a stutter. Mood follows what the agent is actually doing.
import { useMemo } from 'react';
import type { MascotMood } from './Brand';

/* Designed on a 26 x 30 sketch grid and printed at 1.3x that resolution, so the dots read as a
   halftone portrait rather than stripes */
const K = 1.3;
const W = Math.round(26 * K);
const H = Math.round(30 * K);

interface Dot { x: number; y: number; r: number }

/** The bust, worked out once: head lit from the upper left, swept hair, brows, neck, shoulders */
function buildBust(): { body: Dot[]; mouth: Dot[]; pupils: Dot[] } {
  const body: Dot[] = [];
  const mouth: Dot[] = [];
  const pupils: Dot[] = [];
  const light = (() => {
    const v = [-0.55, -0.62, 0.56];
    const len = Math.hypot(...v);
    return v.map((n) => n / len);
  })();
  const cx = 13;
  const cy = 12.2;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      // Position on the sketch grid
      const px = (x + 0.5) / K;
      const py = (y + 0.5) / K;
      const rx = 8.3 - Math.max(0, py - cy) * 0.2;
      const ry = 10.4;
      const nx = (px - cx) / rx;
      const ny = (py - cy) / ry;
      const inHead = nx * nx + ny * ny <= 1;
      const inNeck = py > 20.5 && py < 25 && Math.abs(px - cx) < 3.4;
      const shoulderHalf = 5 + (py - 24.5) * 2.6;
      const inShoulders = py >= 24.5 && Math.abs(px - cx) < Math.min(12.6, shoulderHalf);
      if (!inHead && !inNeck && !inShoulders) continue;

      const inVisor = inHead && py > 9.6 && py < 12 && Math.abs(px - cx) < 6.6;
      const inMouth = inHead && py > 16.4 && py < 18.2 && Math.abs(px - cx) < 3.3;
      const dot = { x: x + 0.5, y: y + 0.5 };
      if (inVisor) {
        if (py > 10 && py < 11.6 && (Math.abs(px - 9.6) < 1.05 || Math.abs(px - 16.4) < 1.05)) pupils.push({ ...dot, r: 0.44 });
        continue;
      }
      if (inMouth) {
        mouth.push({ ...dot, r: 0.36 });
        continue;
      }

      let intensity: number;
      if (inHead) {
        const nz = Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny));
        intensity = Math.max(0.1, nx * light[0] + ny * light[1] + nz * light[2]);
        // Swept hair: a curved hairline, dense dots, a parting on the left
        const hairline = 4.6 + 1.6 * ((px - cx) / 8.3) ** 2 + (px > cx ? (px - cx) * 0.08 : 0);
        if (py < hairline) intensity = Math.abs(px - 9.2) < 0.5 && py > 1.5 ? 0.15 : 0.92;
        if (py > 7.7 && py < 8.8 && Math.abs(Math.abs(px - cx) - 3.6) < 2) intensity = 1; // brows
        if (py > 12.6 && py < 15.2 && px > cx - 0.4 && px < cx + 1.6) intensity *= 0.45; // nose shadow
        if (Math.abs(nx) > 0.9 && py > cy) intensity *= 0.7; // jaw edge
      } else if (inNeck) {
        intensity = 0.26 + (px < cx ? 0.14 : 0);
      } else {
        const collar = Math.abs(Math.abs(px - cx) - (py - 24) * 1.25) < 0.55;
        intensity = collar ? 1 : 0.58 - ((px - 1) / 26) * 0.34;
      }
      const r = 0.08 + 0.36 * Math.min(1, intensity);
      if (r > 0.13) body.push({ ...dot, r: Math.round(r * 100) / 100 });
    }
  }
  return { body, mouth, pupils };
}

let cached: ReturnType<typeof buildBust> | null = null;
const bust = () => (cached ??= buildBust());

const dots = (list: Dot[]) => list.map((d) => <circle key={`${d.x},${d.y}`} cx={d.x} cy={d.y} r={d.r} />);

export function AiHead({ mood = 'idle', size = 'md', className = '', emote, still = false }: { mood?: MascotMood; size?: 'sm' | 'md' | 'lg'; className?: string; emote?: string; still?: boolean }) {
  const { body, mouth, pupils } = bust();
  const id = useMemo(() => `aih${Math.random().toString(36).slice(2, 8)}`, []);
  return (
    <div className={`aih ${size} mood-${mood}${still ? ' still' : ''} ${className}`} aria-hidden="true">
      <svg viewBox="-6.5 -3.9 46.8 46.8" className="aih-svg">
        <defs>
          <g id={`${id}-dots`}>{dots(body)}</g>
        </defs>
        <g className="aih-back">
          {[15, 12, 9, 6].map((half, index) => (
            <rect key={half} className={`aih-ring r${index}`} x={(13 - half) * K} y={(14 - half) * K} width={half * 2 * K} height={half * 2 * K} />
          ))}
          <line className="aih-floor" x1="-6.5" y1="41" x2="40.3" y2="41" />
        </g>
        <g className="aih-bust">
          <use href={`#${id}-dots`} className="aih-ghost c" x="-0.24" />
          <use href={`#${id}-dots`} className="aih-ghost m" x="0.24" />
          <use href={`#${id}-dots`} className="aih-face" />
          <g className="aih-eyes">{dots(pupils)}</g>
          <g className="aih-mouth">{dots(mouth)}</g>
        </g>
        <rect className="aih-scan" x="-6.5" y="-3.9" width="46.8" height="2.8" />
      </svg>
      {emote && <span key={emote} className="emote">{emote}</span>}
    </div>
  );
}

let avatarUrl: string | null = null;

/** A still image of the head for chat avatars: one image instead of hundreds of dots per message */
export function aiHeadAvatarUrl(): string {
  if (avatarUrl) return avatarUrl;
  const { body, pupils } = bust();
  const circles = (list: Dot[], fill: string, dx = 0) => list.map((d) => `<circle cx="${(d.x + dx).toFixed(2)}" cy="${d.y}" r="${d.r}" fill="${fill}"/>`).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-2.6 -1.3 39 39"><rect x="-2.6" y="-1.3" width="39" height="39" fill="#07090c"/>`
    + `${circles(body, '#00f0ff', -0.3)}${circles(body, '#ff2bd6', 0.3)}${circles(body, '#eef7f3')}${circles(pupils, '#00f0ff')}</svg>`;
  avatarUrl = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
  return avatarUrl;
}
