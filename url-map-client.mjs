// Resolves a URL to its content type using the map made by build-url-map.mjs.
// No dependencies. Runs in browsers, Node 20+ and edge runtimes.

/** Reduce a path or absolute URL to one comparable form: "/a/b", or "/" for home. */
export function normalizeUrl(input) {
  let path = String(input).trim().replace(/^[a-z][a-z\d+.-]*:\/\/[^/?#]*/i, '').replace(/[?#].*$/s, '');
  try {
    path = decodeURI(path);
  } catch {
    // Malformed escape: compare it as written.
  }
  return '/' + path.split('/').filter(Boolean).join('/');
}

/** The ways an editor may have stored the same URL in the entry's url field. */
export function storedVariants(input) {
  const path = normalizeUrl(input);
  const out = new Set();
  for (const p of [path, encodeURI(path)]) {
    if (p === '/') out.add('/');
    else for (const v of [p, p + '/', p.slice(1), p.slice(1) + '/']) out.add(v);
  }
  return [...out];
}

/**
 * Content type uid for a URL, or null.
 *
 * Tree format: keys are path segments. "/" is the type of that exact URL and "/*"
 * the type of everything below it unless overridden. A bare number is short for {"/": n}.
 *
 * Every URL known at build time resolves exactly. Any other URL gets the type of its
 * nearest section, so a result is not proof that an entry exists.
 */
export function lookupContentType(map, url) {
  let node = map.tree;
  let inherited;
  for (const segment of normalizeUrl(url).split('/').filter(Boolean)) {
    if (typeof node === 'object') inherited = node['/*'] ?? inherited;
    node = typeof node === 'object' && Object.hasOwn(node, segment) ? node[segment] : undefined;
    if (node === undefined) break;
  }
  const exact = typeof node === 'object' ? node['/'] : node;
  return map.types[exact ?? inherited] ?? null;
}

/** Fetch the map. Accepts the .json file or the .json.gz file, however the host serves it. */
export async function loadUrlMap(mapUrl, init) {
  const res = await fetch(mapUrl, init);
  if (!res.ok) throw new Error(`URL map request failed: ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  // Still gzipped if the host did not send Content-Encoding: gzip.
  const isGzip = bytes[0] === 0x1f && bytes[1] === 0x8b;
  const body = isGzip ? new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')) : bytes;
  const map = JSON.parse(await new Response(body).text());
  if (map.v !== 1) throw new Error(`Unsupported URL map version: ${map.v}`);
  return map;
}

/**
 * Fetch the entry for a URL from the Content Delivery API.
 * Returns { contentType, entry }, or null when there is no such entry (your 404).
 *
 * stack: { apiKey, deliveryToken, environment, host?, branch? }
 * params: extra query parameters, e.g. [['include[]', 'author']]
 */
export async function fetchEntryByUrl(map, url, stack, params = []) {
  const contentType = lookupContentType(map, url);
  if (!contentType) return null;

  const query = new URLSearchParams([
    ['environment', stack.environment],
    ['locale', map.locale],
    ...(map.fallback ? [['include_fallback', 'true']] : []),
    ['query', JSON.stringify({ url: { $in: storedVariants(url) } })],
    ['limit', '1'],
    ...params,
  ]);
  const host = stack.host ?? 'https://cdn.contentstack.io';
  const res = await fetch(`${host}/v3/content_types/${contentType}/entries?${query}`, {
    headers: {
      api_key: stack.apiKey,
      access_token: stack.deliveryToken,
      ...(stack.branch ? { branch: stack.branch } : {}),
    },
  });
  if (!res.ok) throw new Error(`Contentstack request failed: ${res.status} ${await res.text()}`);
  const { entries } = await res.json();
  return entries?.length ? { contentType, entry: entries[0] } : null;
}
