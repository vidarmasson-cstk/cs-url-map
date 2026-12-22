# Contentstack URL map

Lets a client fetch an entry by URL without knowing its content type.

## Build

1. Edit `CONTENT_TYPES` at the top of `build-url-map.mjs`.
2. Set the variables below and run `npm run build` (Node 20+, nothing to install).

| Variable | |
|---|---|
| `CONTENTSTACK_API_KEY` | required |
| `CONTENTSTACK_DELIVERY_TOKEN` | required |
| `CONTENTSTACK_ENVIRONMENT` | required |
| `CONTENTSTACK_REGION` | `na` (default), `eu`, `au`, `azure-na`, `azure-eu`, `gcp-na`, `gcp-eu` |
| `CONTENTSTACK_BRANCH` | optional |
| `LOCALES` | comma separated, default `en-us`; one map per locale |
| `INCLUDE_FALLBACK` | `true` to include entries that fall back to another locale |
| `CONTENT_TYPES` | comma separated, overrides the list in the script |
| `OUT_DIR` | default `dist` |

If any request fails, nothing is written and the exit code is 1.

## Output

Each file is written as `.json`, `.json.gz` and `.json.br`.

- `url-map.<locale>`: what clients load. Contains no titles.
- `url-titles.<locale>`: every `[url, title, typeIndex]`, for search, sitemaps or debugging.

## Use

```js
import { loadUrlMap, fetchEntryByUrl } from './url-map-client.mjs';

const map = await loadUrlMap('/url-map.en-us.json.gz'); // load once and reuse
const found = await fetchEntryByUrl(map, location.pathname, {
  apiKey, deliveryToken, environment,
  host: 'https://eu-cdn.contentstack.com', // default is NA
});
if (!found) show404();
else render(found.contentType, found.entry);
```

To use an SDK instead, call `lookupContentType(map, url)` and query that type.

## How the map works

It stores rules, not a list of URLs. If everything under `/blog` is a `blog_post` except
`/blog/archive`, it holds just that:

```json
{"/*":0,"blog":{"/*":1,"archive":0}}
```

- Every URL known at build time resolves exactly; the build checks each one.
- An unknown URL gets the type of its nearest section. The entry query then comes back empty, which is the 404.
- New entries in an existing section work before the next build. Rebuild (for example from a
  publish webhook) when a URL breaks its section's pattern or a new section appears.
