import { useEffect, useRef, useState } from 'react';
import { del } from '../api';
import { Icon } from '../icons';
import { next, pause, play, refreshTracks, setEnabled, setMuted, setVolume, startOnFirstTap, useMusic, volumeWorks } from '../music';
import { useWorkspace } from '../store';
import { navigate } from './ui';

/** The record at the screen's edge: spins while a song plays; tap it for the controls */
export function MusicDock() {
  const music = useMusic();
  const [open, setOpen] = useState(false);
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void refreshTracks();
    startOnFirstTap();
  }, []);

  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => {
      if (panel.current && !panel.current.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener('pointerdown', close);
    return () => window.removeEventListener('pointerdown', close);
  }, [open]);

  if (!music.tracks.length) return null;
  const silent = music.muted || music.volume === 0;
  const waiting = music.enabled && music.needsTap && !music.playing;

  return (
    <div className={`music-dock${open ? ' open' : ''}`} ref={panel}>
      {waiting && !open && (
        <button className="vinyl-hint" onClick={() => void play()}>Tap to play</button>
      )}
      <button
        className={`vinyl${music.playing ? ' spinning' : ''}${silent ? ' silent' : ''}${waiting ? ' waiting' : ''}`}
        onClick={() => {
          // A tap on the record is itself permission to play on iPhone: start right away if waiting
          if (waiting) void play();
          setOpen((value) => !value);
        }}
        aria-label={music.playing ? `Playing ${music.current?.title ?? 'music'}. Music controls` : 'Music controls'}
        aria-expanded={open}
      >
        <span className="vinyl-label" />
        {silent && music.playing && <span className="vinyl-badge"><Icon name="mute" size={11} /></span>}
      </button>
      {open && (
        <div className="music-panel" role="dialog" aria-label="Music">
          <div className="music-now">
            <span className="music-kicker">{music.playing ? 'Now playing' : music.enabled ? 'Paused' : 'Music is off'}</span>
            <span className="music-title">{music.current?.title ?? 'Shuffle'}</span>
          </div>
          <div className="music-buttons">
            <button className="btn small" onClick={() => (music.playing ? pause() : music.enabled ? void play() : setEnabled(true))} aria-label={music.playing ? 'Pause' : 'Play'}>
              <Icon name={music.playing ? 'pause' : 'play'} size={15} />
            </button>
            <button className="btn small" onClick={() => void next()} aria-label="Next song"><Icon name="skip" size={15} /></button>
            <button className={`btn small${silent ? ' on' : ''}`} onClick={() => setMuted(!music.muted)} aria-label={music.muted ? 'Unmute' : 'Mute'}>
              <Icon name={silent ? 'mute' : 'volume'} size={15} />
            </button>
          </div>
          {volumeWorks() ? (
            <label className="music-volume">
              <span className="sr-only">Volume</span>
              <Icon name="mute" size={13} />
              <input type="range" min={0} max={100} step={1} value={Math.round((music.muted ? 0 : music.volume) * 100)} onChange={(event) => setVolume(Number(event.target.value) / 100)} />
              <Icon name="volume" size={13} />
            </label>
          ) : (
            <p className="small muted">Use your iPhone's side buttons for volume.</p>
          )}
          {music.error && <p className="small bad">{music.error}</p>}
          <button className="link small" onClick={() => { setOpen(false); navigate('music'); }}>Songs and settings</button>
        </div>
      )}
    </div>
  );
}

/** More > Music: upload songs from the phone, remove them, turn the music on or off */
export function MusicSettings() {
  const music = useMusic();
  const { notify } = useWorkspace();
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void refreshTracks();
  }, []);

  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    const list = Array.from(files);
    let added = 0;
    for (let index = 0; index < list.length; index += 1) {
      const file = list[index];
      setBusy(`Uploading ${index + 1} of ${list.length}: ${file.name}`);
      try {
        const res = await fetch('/api/v1/music', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'X-Workbench': '1', 'X-Filename': encodeURIComponent(file.name), 'Content-Type': file.type || 'application/octet-stream' },
          body: file,
        });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          notify(`${file.name}: ${body.error ?? `upload failed (${res.status})`}`, 'error');
        } else {
          added += 1;
        }
      } catch {
        notify(`${file.name}: the upload didn't reach the server`, 'error');
      }
    }
    setBusy(null);
    if (input.current) input.current.value = '';
    await refreshTracks();
    if (added) notify(`🎵 Added ${added} ${added === 1 ? 'song' : 'songs'}. Tap anywhere and the shuffle starts.`, 'success');
  };

  const remove = async (id: string) => {
    try {
      await del(`/api/v1/music/${id}`);
      setConfirm(null);
      await refreshTracks();
    } catch (error) {
      notify((error as Error).message, 'error');
    }
  };

  return (
    <div className="settings-list">
      <section className="setting-card music-settings">
        <div className="setting-head">
          <h3><Icon name="music" size={16} /> Your music</h3>
        </div>
        <p className="small muted">
          Your songs shuffle while you work, stored privately on your server and never in the app's code. iPhone only lets sound start from a tap, so the music begins with your first tap after opening the app. It plays even with the ringer switch on silent; use the side buttons or the slider for volume.
        </p>
        <label className="check-row">
          <input type="checkbox" checked={music.enabled} onChange={(event) => setEnabled(event.target.checked)} />
          <span>Play music in the app</span>
        </label>
        {volumeWorks() ? (
          <label className="music-volume wide">
            <span className="small">Volume</span>
            <input type="range" min={0} max={100} value={Math.round((music.muted ? 0 : music.volume) * 100)} onChange={(event) => setVolume(Number(event.target.value) / 100)} />
            <span className="small nowrap">{music.muted ? 'Muted' : `${Math.round(music.volume * 100)}%`}</span>
          </label>
        ) : (
          <p className="small muted">This iPhone controls web audio volume with its side buttons only.</p>
        )}
        {music.enabled && music.needsTap && music.tracks.length > 0 && (
          <p className="small">iPhone needs one tap to allow sound. Tap Play below, or tap anywhere in the app.</p>
        )}
        <input ref={input} type="file" accept="audio/*,.mp3,.m4a,.wav,.ogg" multiple hidden onChange={(event) => void upload(event.target.files)} />
        <div className="row-actions">
          <button className="btn primary" disabled={Boolean(busy)} onClick={() => input.current?.click()}>
            <Icon name="upload" size={15} /> {busy ? 'Uploading…' : 'Add songs'}
          </button>
          {music.tracks.length > 0 && (
            <button className="btn" onClick={() => void (music.playing ? pause() : play())}>
              <Icon name={music.playing ? 'pause' : 'play'} size={15} /> {music.playing ? 'Pause' : 'Play'}
            </button>
          )}
        </div>
        {busy && <p className="small muted">{busy}</p>}
      </section>

      <section className="setting-card">
        <div className="setting-head"><h3>{music.tracks.length ? `${music.tracks.length} ${music.tracks.length === 1 ? 'song' : 'songs'}` : 'No songs yet'}</h3></div>
        {music.tracks.length === 0 ? (
          <p className="small muted">Tap Add songs and pick MP3s from Files. Up to 30 MB each.</p>
        ) : (
          <ul className="track-list">
            {music.tracks.map((track) => (
              <li key={track.id} className={music.current?.id === track.id ? 'now' : ''}>
                <span className="track-icon">{music.current?.id === track.id && music.playing ? '🔊' : '🎵'}</span>
                <span className="track-title">{track.title}</span>
                <span className="small muted nowrap">{(track.size / 1048576).toFixed(1)} MB</span>
                {confirm === track.id ? (
                  <button className="btn small danger" onClick={() => void remove(track.id)}>Remove</button>
                ) : (
                  <button className="icon-btn small" onClick={() => setConfirm(track.id)} aria-label={`Remove ${track.title}`}><Icon name="trash" size={15} /></button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
