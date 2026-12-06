/*
 * The owner's own music, played in the app while he works. Files are uploaded from the phone and
 * kept in the data folder (never in the repository), served only to the signed-in owner, with
 * byte-range support because Safari on iPhone will only play audio it can request in ranges.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { config } from './config.js';
import { HttpError, readJsonFile, writeJsonFile } from './util.js';
import { audit } from './audit.js';

const MAX_FILE = 30 * 1024 * 1024;
const MAX_TRACKS = 80;
const MAX_TOTAL = 800 * 1024 * 1024;
const ID = /^trk_[A-Za-z0-9_-]{8,40}$/;

export interface Track {
  id: string;
  title: string;
  file: string;
  type: string;
  size: number;
  addedAt: string;
}

const dir = () => path.join(config.dataDir, 'music');
const indexFile = () => path.join(dir(), 'index.json');
const readIndex = (): Track[] => readJsonFile<Track[]>(indexFile(), []);
const writeIndex = (tracks: Track[]) => {
  fs.mkdirSync(dir(), { recursive: true, mode: 0o700 });
  writeJsonFile(indexFile(), tracks);
};

export function listTracks() {
  return readIndex().map(({ id, title, size, addedAt }) => ({ id, title, size, addedAt }));
}

/** What the bytes really are; the name and the browser's claimed type are not trusted */
function sniff(head: Buffer): { ext: string; type: string } | null {
  if (head.length < 12) return null;
  if (head.subarray(0, 3).toString('latin1') === 'ID3') return { ext: 'mp3', type: 'audio/mpeg' };
  if (head[0] === 0xff && (head[1] & 0xe0) === 0xe0) return { ext: 'mp3', type: 'audio/mpeg' };
  if (head.subarray(4, 8).toString('latin1') === 'ftyp') return { ext: 'm4a', type: 'audio/mp4' };
  if (head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WAVE') return { ext: 'wav', type: 'audio/wav' };
  if (head.subarray(0, 4).toString('latin1') === 'OggS') return { ext: 'ogg', type: 'audio/ogg' };
  return null;
}

/** "Spacewalk_Through_It.mp3" or "Cite_Your_Sources_-_usesuno.com.mp3" becomes a readable title */
export function titleFrom(name: string): string {
  const base = path.basename(name).replace(/\.[A-Za-z0-9]{2,4}$/, '');
  const cleaned = base
    .replace(/[_]+/g, ' ')
    .replace(/\s*-\s*usesuno\.com(\s*\d+)?\s*$/i, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return (cleaned || 'Untitled').slice(0, 120);
}

export async function addTrack(req: IncomingMessage, encodedName: string | undefined): Promise<Track> {
  const length = Number(req.headers['content-length'] ?? 0);
  if (length > MAX_FILE) throw new HttpError(413, 'That file is over 30 MB.', 'too_large');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_FILE) throw new HttpError(413, 'That file is over 30 MB.', 'too_large');
    chunks.push(chunk as Buffer);
  }
  const data = Buffer.concat(chunks);
  const kind = sniff(data.subarray(0, 16));
  if (!kind) throw new HttpError(415, 'That is not an MP3, M4A, WAV or OGG file.', 'not_audio');
  const tracks = readIndex();
  if (tracks.length >= MAX_TRACKS) throw new HttpError(409, `The music library holds ${MAX_TRACKS} songs. Remove one first.`, 'library_full');
  if (tracks.reduce((sum, track) => sum + track.size, 0) + data.length > MAX_TOTAL) throw new HttpError(409, 'The music library is full (800 MB). Remove a song first.', 'library_full');
  let name = 'song';
  try {
    name = decodeURIComponent(encodedName ?? 'song');
  } catch {
    /* keep the default */
  }
  const id = `trk_${crypto.randomBytes(9).toString('base64url')}`;
  const file = `${id}.${kind.ext}`;
  fs.mkdirSync(dir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir(), file), data, { mode: 0o600 });
  const track: Track = { id, title: titleFrom(name), file, type: kind.type, size: data.length, addedAt: new Date().toISOString() };
  writeIndex([...tracks, track]);
  audit({ action: 'music.add', outcome: 'ok', detail: { id, title: track.title, size: track.size } });
  return track;
}

export function removeTrack(id: string) {
  if (!ID.test(id)) throw new HttpError(400, 'Unknown song', 'bad_id');
  const tracks = readIndex();
  const track = tracks.find((item) => item.id === id);
  if (!track) throw new HttpError(404, 'That song is not in the library', 'not_found');
  fs.rmSync(path.join(dir(), track.file), { force: true });
  writeIndex(tracks.filter((item) => item.id !== id));
  audit({ action: 'music.remove', outcome: 'ok', detail: { id, title: track.title } });
  return { removed: id };
}

/** Streams a song, honouring Range requests (206) so Safari can play and seek it */
export function streamTrack(id: string, req: IncomingMessage, res: ServerResponse) {
  if (!ID.test(id)) throw new HttpError(400, 'Unknown song', 'bad_id');
  const track = readIndex().find((item) => item.id === id);
  if (!track) throw new HttpError(404, 'That song is not in the library', 'not_found');
  const file = path.join(dir(), track.file);
  const size = fs.statSync(file).size;
  const headers = { 'Content-Type': track.type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=86400' };
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
  if (range && (range[1] || range[2])) {
    let start = range[1] ? Number(range[1]) : size - Number(range[2]);
    let end = range[1] && range[2] ? Number(range[2]) : size - 1;
    start = Math.max(0, start);
    end = Math.min(end, size - 1);
    if (start > end || start >= size) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
      return;
    }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
    if (req.method === 'HEAD') return void res.end();
    fs.createReadStream(file, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { ...headers, 'Content-Length': size });
  if (req.method === 'HEAD') return void res.end();
  fs.createReadStream(file).pipe(res);
}
