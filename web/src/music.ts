/* The music player: one audio element for the whole app, shuffling the owner's songs.
   iPhone rules shape this: sound may only start from a tap, and Safari ignores audio.volume,
   so the volume runs through a Web Audio gain node, created on that first tap. */
import { useSyncExternalStore } from 'react';

export interface Track {
  id: string;
  title: string;
  size: number;
  addedAt: string;
}

interface State {
  tracks: Track[];
  current: Track | null;
  playing: boolean;
  enabled: boolean;
  muted: boolean;
  volume: number;
  needsTap: boolean;
  error: string | null;
}

const read = (key: string, fallback: string) => {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
};
const write = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private mode */
  }
};

let state: State = {
  tracks: [],
  current: null,
  playing: false,
  enabled: read('wb.music', 'on') !== 'off',
  muted: read('wb.musicMuted', '0') === '1',
  volume: Math.min(1, Math.max(0, Number(read('wb.musicVolume', '0.6')) || 0.6)),
  needsTap: true,
  error: null,
};
const listeners = new Set<() => void>();
const set = (patch: Partial<State>) => {
  state = { ...state, ...patch };
  listeners.forEach((listener) => listener());
};

let audio: HTMLAudioElement | null = null;
let context: AudioContext | null = null;
let gain: GainNode | null = null;
let recent: string[] = [];

type AudioSessionNav = Navigator & { audioSession?: { type: string } };

/** iPhone: Web Audio counts as a game sound and the silent switch mutes it, unless the page
    declares itself music playback (Safari 16.4 and later). */
function declarePlayback() {
  const session = (navigator as AudioSessionNav).audioSession;
  if (!session) return false;
  try {
    session.type = 'playback';
    return true;
  } catch {
    return false;
  }
}

function element(): HTMLAudioElement {
  if (!audio) {
    audio = new Audio();
    audio.preload = 'none';
    audio.setAttribute('playsinline', '');
    audio.addEventListener('ended', () => void next());
    audio.addEventListener('playing', () => set({ playing: true, error: null, needsTap: false }));
    audio.addEventListener('pause', () => set({ playing: false }));
    audio.addEventListener('error', () => {
      if (!audio?.getAttribute('src')) return;
      set({ playing: false, error: 'That song would not play. Skipping it.' });
      window.setTimeout(() => void next(), 800);
    });
  }
  return audio;
}

const isIOS = () => /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

/** Whether the in-app volume slider can work. On iPhone a page can't set volume (Safari ignores
    audio.volume) and routing through Web Audio risks silence, so iPhone plays the plain audio
    element (which also ignores the silent switch) and volume stays on the side buttons. */
export const volumeWorks = () => !isIOS();

function applyVolume() {
  const level = state.muted ? 0 : state.volume;
  if (gain && context) gain.gain.setTargetAtTime(level, context.currentTime, 0.05);
  const el = audio;
  if (el) {
    el.muted = state.muted || state.volume === 0; // works everywhere, including iPhone
    if (!gain) el.volume = level; // ignored on iPhone, honoured elsewhere
  }
}

/** Must run inside a tap. Routes the song through Web Audio (so volume works on iPhone) only
    once the audio context is really running; until then the plain element plays on its own,
    because a song wired into a suspended context is silent with no error. */
function ensureContext() {
  if (!volumeWorks()) return;
  declarePlayback();
  const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return;
  if (!context) {
    try {
      context = new Ctx();
    } catch {
      return;
    }
  }
  const wire = () => {
    if (gain || !context || context.state !== 'running') return;
    try {
      const source = context.createMediaElementSource(element());
      gain = context.createGain();
      source.connect(gain).connect(context.destination);
      applyVolume();
    } catch {
      gain = null;
    }
  };
  if (context.state === 'running') wire();
  else void context.resume().then(wire, () => {});
}

function pickRandom(): Track | null {
  const { tracks } = state;
  if (!tracks.length) return null;
  const fresh = tracks.filter((track) => !recent.includes(track.id));
  const pool = fresh.length ? fresh : tracks.filter((track) => track.id !== state.current?.id);
  const choice = (pool.length ? pool : tracks)[Math.floor(Math.random() * (pool.length ? pool.length : tracks.length))];
  recent = [choice.id, ...recent].slice(0, Math.max(0, Math.min(tracks.length - 1, Math.floor(tracks.length / 2))));
  return choice;
}

function load(track: Track | null) {
  const el = element();
  set({ current: track });
  if (track) el.src = `/api/v1/music/${track.id}`;
  else el.removeAttribute('src');
}

export async function refreshTracks() {
  try {
    const res = await fetch('/api/v1/music', { credentials: 'same-origin', headers: { 'X-Workbench': '1' } });
    if (!res.ok) return;
    const { tracks } = (await res.json()) as { tracks: Track[] };
    set({ tracks });
    if (state.current && !tracks.some((track) => track.id === state.current?.id)) {
      element().pause();
      load(null);
    }
    if (!state.current && tracks.length) load(pickRandom());
  } catch {
    /* offline: try again later */
  }
}

export async function play() {
  if (!state.tracks.length) return;
  ensureContext();
  if (!state.current) load(pickRandom());
  applyVolume();
  try {
    await element().play();
    set({ needsTap: false, error: null });
  } catch (error) {
    // Never silent: say what's needed. NotAllowedError means iPhone wants a tap first.
    const name = (error as { name?: string }).name;
    set({ needsTap: true, playing: false, error: name === 'NotAllowedError' ? null : 'The song could not start. Tap the record to try again.' });
  }
}

export function pause() {
  audio?.pause();
}

export async function next() {
  load(pickRandom());
  if (state.enabled && !state.needsTap) await play();
}

export function setEnabled(on: boolean) {
  write('wb.music', on ? 'on' : 'off');
  set({ enabled: on });
  if (on) void play();
  else pause();
}

export function setMuted(muted: boolean) {
  write('wb.musicMuted', muted ? '1' : '0');
  set({ muted });
  applyVolume();
}

export function setVolume(volume: number) {
  const level = Math.min(1, Math.max(0, volume));
  write('wb.musicVolume', String(level));
  set({ volume: level, muted: level === 0 ? state.muted : false });
  if (level > 0) write('wb.musicMuted', '0');
  applyVolume();
}

/** The first tap anywhere (the splash counts) starts the music. On iPhone only the end of a
    touch (touchend, click) counts as permission to play sound, not the touch-down. Taps keep
    trying until a song has really started, since the list may still be loading at first. */
let tapListening = false;
const ACTIVATION = ['touchend', 'click', 'keydown'] as const;
export function startOnFirstTap() {
  if (tapListening) return;
  tapListening = true;
  const start = () => {
    ensureContext();
    if (!state.enabled || !state.needsTap || !state.tracks.length) return;
    void play().then(() => {
      if (!state.needsTap) {
        ACTIVATION.forEach((type) => window.removeEventListener(type, start, true));
        tapListening = false;
      }
    });
  };
  ACTIVATION.forEach((type) => window.addEventListener(type, start, true));
}

export function useMusic(): State {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => state,
  );
}
