#!/usr/bin/env node
// Builds a compressed URL -> content type map from all published entries.
// See README.md for the environment variables and output files.

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { lookupContentType, normalizeUrl, storedVariants } from './url-map-client.mjs';

// ---- Edit this: content types that have a "url" field. ----
// If two types publish the same URL, the one listed first wins.
const CONTENT_TYPES = [
  'page',
  'blog_post',
];

const HOSTS = {
  na: 'https://cdn.contentstack.io',
  eu: 'https://eu-cdn.contentstack.com',
  au: 'https://au-cdn.contentstack.com',
  'azure-na': 'https://azure-na-cdn.contentstack.com',
  'azure-eu': 'https://azure-eu-cdn.contentstack.com',
  'gcp-na': 'https://gcp-na-cdn.contentstack.com',
  'gcp-eu': 'https://gcp-eu-cdn.contentstack.com',
};
const PAGE_SIZE = 100; // Delivery API maximum
const CONCURRENCY = 8;
const MAX_ATTEMPTS = 6;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const list = (value) => value.split(',').map((s) => s.trim()).filter(Boolean);

function readConfig(env) {
  const need = (name) => {
    if (!env[name]) throw new Error(`Missing environment variable ${name}`);
    return env[name];
  };
  const region = (env.CONTENTSTACK_REGION ?? 'na').toLowerCase();
  const host = env.CONTENTSTACK_HOST ?? HOSTS[region];
  if (!host) throw new Error(`Unknown CONTENTSTACK_REGION "${region}". Use one of: ${Object.keys(HOSTS).join(', ')}`);
  return {
    host,
    apiKey: need('CONTENTSTACK_API_KEY'),
    deliveryToken: need('CONTENTSTACK_DELIVERY_TOKEN'),
    environment: need('CONTENTSTACK_ENVIRONMENT'),
    branch: env.CONTENTSTACK_BRANCH,
    contentTypes: env.CONTENT_TYPES ? list(env.CONTENT_TYPES) : CONTENT_TYPES,
    locales: list(env.LOCALES ?? 'en-us'),
    fallback: env.INCLUDE_FALLBACK === 'true',
    outDir: env.OUT_DIR ?? 'dist',
  };
}

/** Run async jobs with at most `max` in flight. */
function limiter(max) {
  let active = 0;
  const waiting = [];
  return async (job) => {
    if (active >= max) await new Promise((resolve) => waiting.push(resolve));
    else active++;
    try {
      return await job();
    } finally {
      const next = waiting.shift();
      if (next) next(); // hand the slot over
      else active--;
    }
  };
}

async function getPage(config, type, locale, skip) {
  const query = new URLSearchParams([
    ['environment', config.environment],
    ['locale', locale],
    ...(config.fallback ? [['include_fallback', 'true']] : []),
    ['only[BASE][]', 'url'],
    ['only[BASE][]', 'title'],
    ['include_count', 'true'],
    ['asc', 'uid'], // stable order, so pages do not shift
    ['limit', PAGE_SIZE],
    ['skip', skip],
  ]);
  const headers = {
    api_key: config.apiKey,
    access_token: config.deliveryToken,
    ...(config.branch ? { branch: config.branch } : {}),
  };
  for (let attempt = 1; ; attempt++) {
    let problem;
    try {
      const res = await fetch(`${config.host}/v3/content_types/${encodeURIComponent(type)}/entries?${query}`, {
        headers,
        signal: AbortSignal.timeout(30_000),
      });
      if (res.ok) return await res.json();
      problem = new Error(`${type} (${locale}): HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
      problem.fatal = res.status !== 429 && res.status < 500;
    } catch (error) {
      problem = new Error(`${type} (${locale}): ${error.message}`, { cause: error });
    }
    if (problem.fatal || attempt === MAX_ATTEMPTS) throw problem;
    await sleep(2 ** attempt * 100 + Math.random() * 100);
  }
}

async function getEntries(config, limit, type, locale) {
  const first = await limit(() => getPage(config, type, locale, 0));
  const skips = [];
  for (let skip = PAGE_SIZE; skip < first.count; skip += PAGE_SIZE) skips.push(skip);
  const rest = await Promise.all(skips.map((skip) => limit(() => getPage(config, type, locale, skip))));

  const byUid = new Map([first, ...rest].flatMap((page) => page.entries).map((e) => [e.uid, e]));
  if (byUid.size < first.count) {
    throw new Error(`${type} (${locale}): got ${byUid.size} of ${first.count} entries. Content probably changed mid-run; run again.`);
  }
  return [...byUid.values()];
}

/**
 * Find the smallest tree of rules that gives every URL its type.
 *
 * Storing each URL is wasteful when, say, everything under /blog is a blog_post. So for
 * each node, working from the leaves up, compute the cost of its subtree for every type
 * it could inherit, and whether setting a new "/*" default there would be cheaper.
 */
export function buildTree(typeByPath, typeCount) {
  const NONE = typeCount; // nothing inherited
  const newNode = () => ({ own: undefined, children: new Map() });
  const root = newNode();
  for (const [path, type] of typeByPath) {
    let node = root;
    for (const segment of path.split('/').filter(Boolean)) {
      if (!node.children.has(segment)) node.children.set(segment, newNode());
      node = node.children.get(segment);
    }
    node.own = type;
  }

  const RULE = 5; // rough characters for one "/*":n
  const measure = (node) => {
    // below[t]: cost of all children if they inherit t
    const below = new Float64Array(typeCount + 1);
    for (const [segment, child] of node.children) {
      measure(child);
      for (let t = 0; t <= typeCount; t++) {
        if (child.cost[t]) below[t] += child.cost[t] + segment.length + 4;
      }
    }
    let best = 0;
    for (let t = 1; t < typeCount; t++) if (below[t] < below[best]) best = t;
    node.best = best;
    node.switches = below.map((cost) => (below[best] + RULE < cost ? 1 : 0));
    node.cost = below.map((cost, t) =>
      Math.min(cost, below[best] + RULE) + (node.own !== undefined && node.own !== t ? RULE : 0));
  };
  measure(root);

  const emit = (node, inherited) => {
    const out = Object.create(null); // so a segment called "__proto__" is just a key
    if (node.own !== undefined && node.own !== inherited) out['/'] = node.own;
    let next = inherited;
    if (node.switches[inherited]) out['/*'] = next = node.best;
    for (const [segment, child] of [...node.children].sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (child.cost[next]) out[segment] = emit(child, next);
    }
    const keys = Object.keys(out);
    return node !== root && keys.length === 1 && keys[0] === '/' ? out['/'] : out;
  };
  return emit(root, NONE);
}

/** Turn fetched rows [{ url, title, type }] into the map, the title index and warnings. */
export function buildMap(rows, { contentTypes, locale, fallback = false }) {
  const warnings = [];
  const typeByPath = new Map();
  const index = [];
  for (const { url, title, type } of rows) {
    if (typeof url !== 'string' || !url.trim()) {
      warnings.push(`${type}: "${title}" has no url, skipped`);
      continue;
    }
    const path = normalizeUrl(url);
    if (!storedVariants(path).includes(url)) {
      warnings.push(`${type}: "${url}" is not a plain path, so a client could not query for it, skipped`);
      continue;
    }
    const typeIndex = contentTypes.indexOf(type);
    const existing = typeByPath.get(path);
    if (existing !== undefined) {
      warnings.push(`${path} is used more than once (${contentTypes[existing]}, ${type}), using ${contentTypes[existing]}`);
      continue;
    }
    typeByPath.set(path, typeIndex);
    index.push([path, title ?? '', typeIndex]);
  }
  index.sort(([a], [b]) => (a < b ? -1 : 1));

  const map = {
    v: 1,
    locale,
    ...(fallback ? { fallback } : {}),
    types: contentTypes,
    tree: buildTree(typeByPath, contentTypes.length),
  };
  // Check the serialized map with the real client code before anyone relies on it.
  const parsed = JSON.parse(JSON.stringify(map));
  for (const [path, , type] of index) {
    const got = lookupContentType(parsed, path);
    if (got !== contentTypes[type]) throw new Error(`Map check failed: ${path} gave ${got}, expected ${contentTypes[type]}`);
  }
  return { map, index: { v: 1, locale, types: contentTypes, entries: index }, warnings };
}

async function writeCompressed(file, data) {
  const json = Buffer.from(JSON.stringify(data));
  const gz = gzipSync(json, { level: 9 });
  const br = brotliCompressSync(json, {
    params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: json.length },
  });
  await Promise.all([writeFile(file, json), writeFile(`${file}.gz`, gz), writeFile(`${file}.br`, br)]);
  console.log(`  ${file}: ${json.length} B, gzip ${gz.length} B, brotli ${br.length} B`);
}

async function main() {
  const config = readConfig(process.env);
  if (!config.contentTypes.length) throw new Error('No content types configured');
  const limit = limiter(CONCURRENCY);

  // Fetch and build everything first: any failure leaves the previous files untouched.
  const results = await Promise.all(config.locales.map(async (locale) => {
    const perType = await Promise.all(config.contentTypes.map(async (type) => {
      const entries = await getEntries(config, limit, type, locale);
      return entries.map(({ url, title }) => ({ url, title, type }));
    }));
    return { locale, ...buildMap(perType.flat(), { ...config, locale }) };
  }));

  for (const { locale, index } of results) {
    if (!index.entries.length) throw new Error(`No URLs found for locale ${locale}; nothing written`);
  }
  await mkdir(config.outDir, { recursive: true });
  for (const { locale, map, index, warnings } of results) {
    console.log(`${locale}: ${index.entries.length} URLs`);
    for (const warning of warnings) console.warn(`  warning: ${warning}`);
    await writeCompressed(join(config.outDir, `url-map.${locale}.json`), map);
    await writeCompressed(join(config.outDir, `url-titles.${locale}.json`), index);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  });
}
