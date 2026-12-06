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

function element(): HTMLAudioElement {
  if (!audio) {
    audio = new Audio();
    audio.preload = 'none';
    audio.setAttribute('playsinline', '');
    audio.addEventListener('ended', () => void next());
    audio.addEventListener('playing', () => set({ playing: true, error: null }));
    audio.addEventListener('pause', () => set({ playing: false }));
    audio.addEventListener('error', () => {
      set({ playing: false, error: 'That song would not play. Skipping it.' });
      window.setTimeout(() => void next(), 800);
    });
  }
  return audio;
}

function applyVolume() {
  const level = state.muted ? 0 : state.volume;
  if (gain && context) gain.gain.setTargetAtTime(level, context.currentTime, 0.05);
  else if (audio) audio.volume = level; // desktop browsers honour this before Web Audio starts
}

/** Must run inside a tap: wires the element into Web Audio so volume works on iPhone */
function ensureContext() {
  if (context) {
    if (context.state === 'suspended') void context.resume();
    return;
  }
  const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return;
  try {
    context = new Ctx();
    const source = context.createMediaElementSource(element());
    gain = context.createGain();
    source.connect(gain).connect(context.destination);
    applyVolume();
  } catch {
    context = null;
    gain = null;
  }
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
    set({ needsTap: false });
  } catch {
    set({ needsTap: true });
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

/** The first tap anywhere (the splash counts) starts the music, as iPhone requires. Taps keep
    trying until a song has actually started (the list may still be loading on the very first tap). */
let tapListening = false;
export function startOnFirstTap() {
  if (tapListening) return;
  tapListening = true;
  const start = () => {
    ensureContext();
    if (!state.enabled || !state.needsTap) return;
    if (!state.tracks.length) return;
    void play().then(() => {
      if (!state.needsTap) {
        window.removeEventListener('pointerdown', start, true);
        window.removeEventListener('keydown', start, true);
        tapListening = false;
      }
    });
  };
  window.addEventListener('pointerdown', start, true);
  window.addEventListener('keydown', start, true);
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
