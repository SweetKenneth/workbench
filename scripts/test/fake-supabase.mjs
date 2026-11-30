// Stand-ins for the Supabase services FAILSAFE talks to, for tests only:
//   storage(...)    Storage API (buckets, list, signed links, upload) plus /rest/v1/ (OpenAPI)
//   management(...) Management API (secrets, api-keys, functions/deploy)
// Shapes follow the real APIs as the Supabase clients use them; they hold everything in memory.
import crypto from 'node:crypto';
import http from 'node:http';

const json = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
const readBody = (req) => new Promise((resolve) => { const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => resolve(Buffer.concat(chunks))); });
const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

export async function storage({ serviceKey, buckets = [], files = {}, openapi = null, users = {} }) {
  const state = { buckets: new Map(buckets.map((b) => [b.id, { ...b }])), files: new Map(Object.entries(files).map(([k, v]) => [k, { body: Buffer.from(v.body), mimetype: v.mimetype, cacheControl: v.cacheControl ?? '3600' }])), tokens: new Map(), uploads: [] };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = decodeURIComponent(url.pathname);
    // Signed downloads carry their own token, no key
    const signedGet = /^\/storage\/v1\/object\/sign\/([^/]+)\/(.+)$/.exec(p);
    if (req.method === 'GET' && signedGet) {
      const key = `${signedGet[1]}/${signedGet[2]}`;
      if (state.tokens.get(url.searchParams.get('token')) !== key) return json(res, 400, { error: 'InvalidJWT' });
      const file = state.files.get(key);
      res.writeHead(200, { 'Content-Type': file.mimetype, 'Content-Length': file.body.length });
      return res.end(file.body);
    }
    if (req.method === 'GET' && p === '/auth/v1/user') {
      const email = users[(req.headers.authorization ?? '').replace(/^Bearer /, '')];
      return email ? json(res, 200, { id: crypto.randomUUID(), email }) : json(res, 401, { msg: 'invalid JWT' });
    }
    if (req.headers.authorization !== `Bearer ${serviceKey}` || req.headers.apikey !== serviceKey) return json(res, 401, { error: 'Unauthorized' });
    const body = await readBody(req);
    if (req.method === 'GET' && p === '/rest/v1/') return json(res, 200, openapi ?? {});
    if (req.method === 'GET' && p === '/storage/v1/bucket') return json(res, 200, [...state.buckets.values()]);
    if (req.method === 'POST' && p === '/storage/v1/bucket') {
      const b = JSON.parse(body);
      if (state.buckets.has(b.id)) return json(res, 400, { statusCode: '409', error: 'Duplicate', message: 'The resource already exists' });
      state.buckets.set(b.id, b);
      return json(res, 200, { name: b.id });
    }
    const putBucket = /^\/storage\/v1\/bucket\/([^/]+)$/.exec(p);
    if (req.method === 'PUT' && putBucket) { state.buckets.set(putBucket[1], JSON.parse(body)); return json(res, 200, { message: 'Successfully updated' }); }
    const list = /^\/storage\/v1\/object\/list\/([^/]+)$/.exec(p);
    if (req.method === 'POST' && list) {
      const { prefix = '', limit = 100, offset = 0 } = JSON.parse(body);
      const seen = new Map();
      for (const [key, file] of state.files) {
        if (!key.startsWith(`${list[1]}/${prefix}`)) continue;
        const rest = key.slice(list[1].length + 1 + prefix.length);
        const [first, ...more] = rest.split('/');
        if (more.length) seen.set(first, { name: first, id: null, metadata: null });
        else seen.set(first, { name: first, id: crypto.randomUUID(), metadata: { size: file.body.length, mimetype: file.mimetype, cacheControl: `max-age=${file.cacheControl}` } });
      }
      return json(res, 200, [...seen.values()].sort((a, b) => a.name.localeCompare(b.name)).slice(offset, offset + limit));
    }
    const sign = /^\/storage\/v1\/object\/sign\/([^/]+)$/.exec(p);
    if (req.method === 'POST' && sign) {
      const { paths } = JSON.parse(body);
      return json(res, 200, paths.map((path) => {
        const token = crypto.randomBytes(12).toString('hex');
        state.tokens.set(token, `${sign[1]}/${path}`);
        return { error: null, path, signedURL: `/object/sign/${sign[1]}/${path.split('/').map(encodeURIComponent).join('/')}?token=${token}` };
      }));
    }
    const remove = /^\/storage\/v1\/object\/([^/]+)$/.exec(p);
    if (req.method === 'DELETE' && remove) {
      const { prefixes } = JSON.parse(body);
      for (const name of prefixes) state.files.delete(`${remove[1]}/${name}`);
      return json(res, 200, prefixes.map((name) => ({ name })));
    }
    const read = /^\/storage\/v1\/object\/([^/]+)\/(.+)$/.exec(p);
    if (req.method === 'GET' && read) {
      const file = state.files.get(`${read[1]}/${read[2]}`);
      if (!file) return json(res, 404, { error: 'not_found' });
      res.writeHead(200, { 'Content-Type': file.mimetype ?? 'application/octet-stream', 'Content-Length': file.body.length });
      return res.end(file.body);
    }
    const upload = /^\/storage\/v1\/object\/([^/]+)\/(.+)$/.exec(p);
    if (req.method === 'POST' && upload) {
      const key = `${upload[1]}/${upload[2]}`;
      if (!state.buckets.has(upload[1])) return json(res, 404, { error: 'Bucket not found' });
      if (state.files.has(key) && req.headers['x-upsert'] !== 'true') return json(res, 400, { error: 'Duplicate' });
      state.files.set(key, { body, mimetype: req.headers['content-type'], cacheControl: req.headers['cache-control'] });
      state.uploads.push(key);
      return json(res, 200, { Key: key });
    }
    json(res, 404, { error: `no route ${req.method} ${p}` });
  });
  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}`, state, close: () => server.close() };
}

export async function management({ token, keys }) {
  const state = { secrets: new Map(), deploys: [] };
  const server = http.createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) return json(res, 401, { message: 'Unauthorized' });
    const url = new URL(req.url, 'http://x');
    const body = await readBody(req);
    const secrets = /^\/v1\/projects\/([^/]+)\/secrets$/.exec(url.pathname);
    if (secrets && req.method === 'POST') { for (const item of JSON.parse(body)) state.secrets.set(item.name, item.value); return json(res, 201, {}); }
    if (secrets && req.method === 'GET') return json(res, 200, [...state.secrets.keys()].map((name) => ({ name, value: crypto.createHash('sha256').update(state.secrets.get(name)).digest('hex') })));
    if (/^\/v1\/projects\/[^/]+\/api-keys$/.test(url.pathname)) return json(res, 200, [{ name: 'anon', api_key: keys.anon }, { name: 'service_role', api_key: keys.service }]);
    if (/^\/v1\/projects\/[^/]+\/functions\/deploy$/.test(url.pathname) && req.method === 'POST') {
      const form = await new Request('http://x', { method: 'POST', headers: { 'content-type': req.headers['content-type'] }, body }).formData();
      const metadata = JSON.parse(form.get('metadata'));
      const files = form.getAll('file').map((file) => file.name);
      state.deploys.push({ slug: url.searchParams.get('slug'), metadata, files });
      return json(res, 201, { id: crypto.randomUUID(), slug: url.searchParams.get('slug'), name: metadata.name, status: 'ACTIVE', version: 1 });
    }
    json(res, 404, { message: 'not found' });
  });
  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}`, state, close: () => server.close() };
}
