import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildMap } from './build-url-map.mjs';
import { fetchEntryByUrl, loadUrlMap, lookupContentType } from './url-map-client.mjs';

const script = fileURLToPath(new URL('./build-url-map.mjs', import.meta.url));
const run = (env) => new Promise((resolve) => {
  execFile(process.execPath, [script], { env: { ...process.env, ...env } }, (error, stdout, stderr) =>
    resolve({ code: error?.code ?? 0, stdout, stderr }));
});

const pages = [
  { uid: 'p0', url: '/', title: 'Home' },
  { uid: 'p1', url: '/about/', title: 'About' },
  { uid: 'p2', url: '/blog', title: 'Blog' },
  { uid: 'p3', url: '/blog/archive', title: 'Archive' },
  { uid: 'p4', url: '/caf\u00e9', title: 'Café' },
  { uid: 'p5', url: '/__proto__/constructor', title: 'Odd' },
  { uid: 'p6', title: 'No URL' },
  { uid: 'p7', url: 'https://elsewhere.example/x', title: 'External' },
];
const posts = Array.from({ length: 250 }, (_, i) => ({ uid: `b${String(i).padStart(3, '0')}`, url: `/blog/post-${i}`, title: `Post ${i}` }));
posts.push({ uid: 'dup', url: '/about', title: 'Clash' });
const stackData = { page: pages, blog_post: posts };

async function mockApi(t) {
  let throttled = false;
  const files = {};
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (files[u.pathname]) return res.end(files[u.pathname]);
    const send = (status, body) => res.writeHead(status).end(JSON.stringify(body));
    if (req.headers.api_key !== 'key' || req.headers.access_token !== 'token') return send(401, { error: 'auth' });
    const skip = Number(u.searchParams.get('skip') ?? 0);
    if (skip === 100 && !throttled) { throttled = true; return send(429, {}); }
    let entries = stackData[u.pathname.split('/')[3]];
    if (!entries) return send(422, { error_message: 'content type not found' });
    const query = JSON.parse(u.searchParams.get('query') ?? '{}');
    if (query.url) entries = entries.filter((e) => query.url.$in.includes(e.url));
    send(200, { count: entries.length, entries: entries.slice(skip, skip + Number(u.searchParams.get('limit'))) });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { host: `http://127.0.0.1:${server.address().port}`, files, wasThrottled: () => throttled };
}

test('build, load and fetch end to end', async (t) => {
  const api = await mockApi(t);
  const OUT_DIR = await mkdtemp(join(tmpdir(), 'url-map-'));
  const env = {
    CONTENTSTACK_HOST: api.host, CONTENTSTACK_API_KEY: 'key', CONTENTSTACK_DELIVERY_TOKEN: 'token',
    CONTENTSTACK_ENVIRONMENT: 'production', CONTENT_TYPES: 'page,blog_post', OUT_DIR,
  };
  const { code, stderr } = await run(env);
  assert.equal(code, 0, stderr);
  assert.ok(api.wasThrottled(), 'a 429 was retried');
  assert.match(stderr, /"No URL" has no url/);
  assert.match(stderr, /elsewhere\.example.*skipped/);
  assert.match(stderr, /\/about is used more than once/);

  api.files['/map.gz'] = await readFile(join(OUT_DIR, 'url-map.en-us.json.gz'));
  api.files['/map'] = await readFile(join(OUT_DIR, 'url-map.en-us.json'));
  const map = await loadUrlMap(`${api.host}/map.gz`);
  assert.deepEqual(map, await loadUrlMap(`${api.host}/map`));

  const stack = { host: api.host, apiKey: 'key', deliveryToken: 'token', environment: 'production' };
  const get = async (url) => {
    const found = await fetchEntryByUrl(map, url, stack);
    return found && [found.contentType, found.entry.title];
  };
  assert.deepEqual(await get('/'), ['page', 'Home']);
  assert.deepEqual(await get('/about?x=1#y'), ['page', 'About']);
  assert.deepEqual(await get('/blog/'), ['page', 'Blog']);
  assert.deepEqual(await get('/blog/archive'), ['page', 'Archive']);
  assert.deepEqual(await get('https://www.example.com/blog/post-249'), ['blog_post', 'Post 249']);
  assert.deepEqual(await get('/caf%C3%A9'), ['page', 'Café']);
  assert.deepEqual(await get('/__proto__/constructor'), ['page', 'Odd']);
  assert.equal(await get('/blog/not-there'), null);
  assert.equal(lookupContentType(map, '/blog/published-after-build'), 'blog_post');

  const titles = JSON.parse(await readFile(join(OUT_DIR, 'url-titles.en-us.json')));
  assert.equal(titles.entries.length, 256);
});

test('a failing content type writes nothing', async (t) => {
  const api = await mockApi(t);
  const OUT_DIR = await mkdtemp(join(tmpdir(), 'url-map-'));
  const { code, stderr } = await run({
    CONTENTSTACK_HOST: api.host, CONTENTSTACK_API_KEY: 'key', CONTENTSTACK_DELIVERY_TOKEN: 'token',
    CONTENTSTACK_ENVIRONMENT: 'production', CONTENT_TYPES: 'page,missing', OUT_DIR,
  });
  assert.equal(code, 1);
  assert.match(stderr, /missing.*422/);
  assert.deepEqual(await readdir(OUT_DIR), []);
});

test('random trees resolve every URL exactly', () => {
  const contentTypes = ['a', 'b', 'c', 'd'];
  const pick = (n) => Math.floor(Math.random() * n);
  for (let round = 0; round < 300; round++) {
    const rows = Array.from({ length: 1 + pick(60) }, () => ({
      url: '/' + Array.from({ length: pick(5) }, () => 'xyz'[pick(3)]).join('/'),
      title: 't', type: contentTypes[pick(4)],
    }));
    const { index, map } = buildMap(rows, { contentTypes, locale: 'en-us' }); // throws on any mismatch
    for (const [path, , type] of index.entries) assert.equal(lookupContentType(map, path), contentTypes[type]);
  }
});
