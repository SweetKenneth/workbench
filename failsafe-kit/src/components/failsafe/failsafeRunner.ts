// FAILSAFE v2 runner: drives the "failsafe" edge function one small step at a time, and builds a
// zip in the browser for backups small enough to hold in a phone's memory. No React in here.

export type Invoke = (op: string, body?: Record<string, unknown>) => Promise<any>;
export interface Progress { stage: string; done: number; total: number; line?: string }

async function retry<T>(work: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try { return await work(); } catch (error) {
      if (attempt >= attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1500 * attempt));
    }
  }
}

export async function runBackup(invoke: Invoke, options: { passphrase?: string; onProgress?: (p: Progress) => void } = {}) {
  const report = (p: Progress) => options.onProgress?.(p);
  report({ stage: "Planning and saving the schema", done: 0, total: 1 });
  const plan = await invoke("start", { passphrase: options.passphrase ?? "" });
  const parts: unknown[] = [];
  let rows = 0;
  for (let index = 0; index < plan.slices.length; index += 1) {
    const part = await retry(() => invoke("slice", { id: plan.id, index }));
    parts.push(part);
    rows += part.rows;
    report({ stage: "Copying the database", done: index + 1, total: plan.slices.length, line: `${part.schema}.${part.table}: ${part.rows} rows` });
  }
  const buckets = plan.buckets.map((b: any) => ({ id: b.id, name: b.name, public: b.public, file_size_limit: b.file_size_limit ?? null, allowed_mime_types: b.allowed_mime_types ?? null }));
  const objects: { bucket: string; path: string; size: number; mimetype: string | null; cacheControl: string | null }[] = [];
  for (const [i, bucket] of buckets.entries()) {
    const queue = [""];
    while (queue.length) {
      const prefix = queue.shift()!;
      for (let offset = 0; ; offset += 1000) {
        const { entries } = await retry(() => invoke("storage", { bucket: bucket.id, prefix, offset }));
        for (const e of entries) {
          if (e.id === null || e.id === undefined) queue.push(`${prefix}${e.name}/`);
          else objects.push({ bucket: bucket.id, path: `${prefix}${e.name}`, size: Number(e.metadata?.size ?? 0), mimetype: e.metadata?.mimetype ?? null, cacheControl: e.metadata?.cacheControl ?? null });
        }
        if (entries.length < 1000) break;
      }
    }
    report({ stage: "Listing storage", done: i + 1, total: buckets.length, line: `${bucket.id}: ${objects.filter((o) => o.bucket === bucket.id).length} files` });
  }
  const result = await invoke("finish", { id: plan.id, parts, buckets, objects });
  report({ stage: "Done", done: 1, total: 1, line: `${result.tables} tables, ${rows} rows, ${objects.length} files` });
  return { id: plan.id as string, tables: result.tables as number, rows, files: objects.length, bytes: objects.reduce((n, o) => n + o.size, 0), secretsIncluded: plan.secretsIncluded as boolean, notes: plan.notes as string[] };
}

/* ------------------------------------------------------------------ zip (store, no compression) */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; }
  return table;
})();
export function crc32(data: Uint8Array) {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function zip(entries: { name: string; data: Uint8Array }[]): Uint8Array[] {
  const out: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const enc = new TextEncoder();
  for (const entry of entries) {
    const name = enc.encode(entry.name);
    const crc = crc32(entry.data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint16(6, 0x0800, true); local.setUint16(8, 0, true);
    local.setUint32(14, crc, true); local.setUint32(18, entry.data.length, true); local.setUint32(22, entry.data.length, true); local.setUint16(26, name.length, true);
    const head = new DataView(new ArrayBuffer(46));
    head.setUint32(0, 0x02014b50, true); head.setUint16(4, 20, true); head.setUint16(6, 20, true); head.setUint16(8, 0x0800, true);
    head.setUint32(16, crc, true); head.setUint32(20, entry.data.length, true); head.setUint32(24, entry.data.length, true); head.setUint16(28, name.length, true); head.setUint32(42, offset, true);
    out.push(new Uint8Array(local.buffer), name, entry.data);
    central.push(new Uint8Array(head.buffer), name);
    offset += 30 + name.length + entry.data.length;
  }
  const size = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true); end.setUint32(12, size, true); end.setUint32(16, offset, true);
  return [...out, ...central, new Uint8Array(end.buffer)];
}

export const ZIP_LIMIT_BYTES = 1_500_000_000;

/** Fetches every file of a backup (via its short-lived links) and returns the zip parts. */
export async function buildZip(invoke: Invoke, id: string, fetcher: typeof fetch = fetch, onProgress?: (p: Progress) => void) {
  const { manifest, files, storage } = await invoke("download", { id });
  const total = Object.keys(files).length + storage.length;
  const estimate = manifest.tables.reduce((n: number, t: any) => n + t.parts.reduce((m: number, p: any) => m + p.bytes, 0), 0)
    + manifest.storage.objects.reduce((n: number, o: any) => n + o.size, 0);
  if (estimate > ZIP_LIMIT_BYTES) throw new Error(`This backup is ${(estimate / 1e9).toFixed(1)} GB, too big to zip on this device. Use "Copy Command Handler link" instead.`);
  if (total > 65000) throw new Error(`This backup has ${total} files, too many for one zip on this device. Use "Copy Command Handler link" instead.`);
  const entries: { name: string; data: Uint8Array }[] = [];
  let done = 0;
  for (const [name, url] of Object.entries(files) as [string, string][]) {
    entries.push({ name, data: new Uint8Array(await (await retry(() => fetcher(url).then((r) => { if (!r.ok) throw new Error(`${name}: ${r.status}`); return r; }))).arrayBuffer()) });
    onProgress?.({ stage: "Downloading", done: ++done, total });
  }
  for (const item of storage as { bucket: string; path: string; url: string }[]) {
    entries.push({ name: `storage/${item.bucket}/${item.path}`, data: new Uint8Array(await (await retry(() => fetcher(item.url).then((r) => { if (!r.ok) throw new Error(`${item.path}: ${r.status}`); return r; }))).arrayBuffer()) });
    onProgress?.({ stage: "Downloading", done: ++done, total });
  }
  return zip(entries);
}
