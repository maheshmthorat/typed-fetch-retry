# typed-fetch-retry

[![npm](https://img.shields.io/npm/v/typed-fetch-retry)](https://www.npmjs.com/package/typed-fetch-retry)
[![bundle](https://img.shields.io/bundlephobia/minzip/typed-fetch-retry)](https://bundlephobia.com/package/typed-fetch-retry)
[![CI](https://github.com/maheshmthorat/typed-fetch-retry/actions/workflows/ci.yml/badge.svg)](https://github.com/maheshmthorat/typed-fetch-retry/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A type-safe wrapper over native `fetch` with exponential-backoff retries, jitter,
per-attempt and total timeouts, automatic JSON handling, and structured errors.
Zero dependencies — only standard Web APIs (`fetch`, `AbortController`,
`AbortSignal.any`, `URLSearchParams`) — and only ≈2.2 KB minified + gzipped.

Runs identically in Node.js 20+, Bun, Deno, Cloudflare Workers, and modern browsers.

## Install

```sh
npm install typed-fetch-retry
```

## Quickstart

```ts
import { typedFetch, createFetch, FetchError } from 'typed-fetch-retry';

interface User {
  id: string;
  email: string;
}

// 1. Direct generic request
const user = await typedFetch<User>('https://api.example.com/users/1', {
  timeout: 5000,
  retry: {
    attempts: 3,
    baseDelay: 300,
    maxDelay: 10_000,
    jitter: 'full', // 'full' | 'equal' | 'decorrelated' | 'none'
  },
});

// 2. Pre-configured client instance with baseURL, default headers & hooks
const api = createFetch({
  baseURL: 'https://api.example.com',
  timeout: 8000,
  headers: { Authorization: 'Bearer token' },
  retry: { attempts: 3 },
  onRetry: ({ attempt, delay, error }) => {
    console.warn(`Retry #${attempt} in ${delay}ms`, error.message);
  },
});

// Ergonomic HTTP method helpers with typed request & response bodies
const created = await api.post<User, { email: string }>('/users', {
  body: { email: 'dev@example.com' }, // JSON-serialized automatically
  query: { notify: true },
});
```

## Features

- **Retries with exponential backoff + jitter** — and automatic `Retry-After` handling (delta-seconds or HTTP-date, capped by `maxDelay`) on `429`/`503`.
- **Composable timeouts** — a per-attempt `timeout` plus an overall `totalTimeout` across all attempts and sleeps. Your `options.signal` is merged cleanly via `AbortSignal.any` (with a listener fallback everywhere else). Timeouts are distinguishable from caller aborts: `error.isTimeout` / `cause.name === 'TimeoutError'` vs `'AbortError'`.
- **Smart retry eligibility** — by default: statuses `[408, 425, 429, 500, 502, 503, 504]`, idempotent methods only (`GET`, `HEAD`, `OPTIONS`, `PUT`, `DELETE`), plus transient network errors (`TypeError`, as fetch rejects with per spec — programming errors from a custom fetch fail fast) and timeouts, including timeouts that fire while the response body downloads. Never retries when your signal is aborted, and never retries single-use stream bodies.
- **Automatic bodies** — plain objects/arrays are JSON-stringified with `Content-Type: application/json` (unless already set); `string`, `FormData`, `URLSearchParams`, `Blob`, `ArrayBuffer`, `ReadableStream` pass through untouched.
- **Typed responses** — `parseAs: 'json'` (default, `undefined` on `204`/empty bodies), `'text' | 'blob' | 'arrayBuffer' | 'raw'`.
- **Structured errors** — every failure is a `FetchError` (see below).

## Retry & jitter configuration

| Option | Default | Meaning |
| --- | --- | --- |
| `attempts` | `3` | **Total** tries including the first (`3` = 1 try + 2 retries, `1` = off) |
| `baseDelay` | `300` | Backoff ceiling for the first retry, in ms; doubles per attempt |
| `maxDelay` | `10_000` | Maximum delay in ms; also caps `Retry-After` |
| `jitter` | `'full'` | See formulas below |
| `retryStatus` | `[408, 425, 429, 500, 502, 503, 504]` | Statuses eligible for retry |
| `retryMethods` | `['GET','HEAD','OPTIONS','PUT','DELETE']` | Methods eligible for retry; add `'POST'` to opt in |
| `shouldRetry` | — | Custom predicate replacing the defaults (see recipe below) |

With `ceiling = min(maxDelay, baseDelay * 2 ** attempt)` for the failed attempt:

| Jitter | Delay |
| --- | --- |
| `'full'` (default) | `random * ceiling` |
| `'equal'` | `ceiling / 2 + random * ceiling / 2` |
| `'decorrelated'` | `min(maxDelay, baseDelay + random * (prevDelay * 3 - baseDelay))` |
| `'none'` | `ceiling` |

`full` spreads retries randomly under the ceiling, which prevents thundering herds
when many clients hit a struggling API at once.

## Request options

| Option | Type | Notes |
| --- | --- | --- |
| `body` | `unknown` | Objects/arrays → JSON; `FormData`/`Blob`/… pass through |
| `query` | `Record<string, string \| number \| boolean \| null \| undefined>` | Appended to the URL; `null`/`undefined` skipped |
| `timeout` | `number` | Per-attempt timeout in ms |
| `totalTimeout` | `number` | Overall budget across attempts + sleeps in ms |
| `signal` | `AbortSignal` | Your cancellation signal (never retried on abort) |
| `parseAs` | `'json' \| 'text' \| 'blob' \| 'arrayBuffer' \| 'raw'` | Default `'json'` |
| `retry` | `RetryOptions` | Merged over the client's retry defaults |
| `onRetry` | `({ attempt, delay, error, response }) => void` | Fired before each backoff sleep |
| `fetch` | `typeof fetch` | Custom implementation (tests, Workers bindings) |
| *(all other `RequestInit` fields)* | — | `headers`, `credentials`, `mode`, `cache`, … are forwarded |

`createFetch` additionally accepts `baseURL` (prepended to relative URLs) and any of
the above as defaults. Per-request options always win. Headers merge with
per-request values winning; `query` objects merge the same way.

## Error handling

All request failures throw `FetchError<TError>` — HTTP errors, network failures, timeouts,
aborts and JSON parse failures alike. The original error is preserved as `cause`.
(Malformed URLs are the one exception: they throw `TypeError`, exactly like native fetch.)

```ts
import { typedFetch, FetchError } from 'typed-fetch-retry';

interface ApiError {
  error: string;
  code: number;
}

try {
  await typedFetch<User>('https://api.example.com/users/1', { timeout: 5000 });
} catch (err) {
  if (err instanceof FetchError<ApiError>) {
    err.status;     // HTTP status (0 for network/timeout/abort)
    err.statusText; // e.g. 'Not Found'
    err.url;        // fully resolved request URL
    err.method;     // 'GET'
    err.data;       // parsed error body: ApiError | string | undefined
    err.response;   // raw Response (body already consumed into `data`)
    err.attempt;    // attempts made when thrown (1-based)
    err.isTimeout;  // true for timeout/totalTimeout failures
    err.cause;      // original error ('TimeoutError' vs 'AbortError', TypeError, SyntaxError, ...)
  }
}
```

### Custom `shouldRetry` recipe

The predicate receives `{ attempt, error, response? }` and **replaces** the default
status/method rules (it is never consulted after the last attempt, nor when your own
signal aborted). For example, retry `429`s for one specific endpoint, or retry a
`400` that carries a `retryable: true` flag:

```ts
const api = createFetch({
  retry: {
    attempts: 4,
    shouldRetry: ({ error }) => error.status === 429 || error.status === 503,
  },
});

// Or: opt non-idempotent writes in by method instead of a predicate
await typedFetch('https://api.example.com/jobs', {
  method: 'POST', // retried here because retryMethods includes POST
  retry: { retryMethods: ['GET', 'POST'] },
});
```

## Notes

- **Stream bodies are single-use, so they are never retried.** If `body` is a
  `ReadableStream`, `attempts` is forced to `1` (a retry would fail with "body
  locked" and mask the real error) and `duplex: 'half'` is set automatically for
  Node. For retryable uploads, buffer the body first (`Blob`/`ArrayBuffer`/string).
- A `Request` input contributes its URL, method and headers. Its body, when present
  and not overridden via `body`, is buffered once via `clone()` and replayed on
  retries.
- Custom verbs without helpers go through `api.request(url, { method: 'PROPFIND' })`
  or standalone `typedFetch`.
- Auto-JSON detection uses `body.constructor === Object` (plus arrays), so bodies
  created with `Object.create(null)` are passed through to fetch untouched — wrap
  them in a plain `{ ...body }` if you need serialization.
- On HTTP errors the body is read into `error.data`; `error.response.body` is
  therefore already consumed. Use `parseAs: 'raw'` on success paths where you need
  the untouched `Response`.

## Development

```sh
npm install
npm test       # build + type-check + node:test suite (mocked fetch)
npm run size   # verify against the minified+gzipped bundle-size budget
npm run build  # tsup → dist/index.js (ESM), dist/index.cjs (CJS), .d.ts
```

Runtime requires Node.js 20+ (or any modern browser/edge runtime). The test suite
runs on Node 22+ (`node --test` with TypeScript type-stripping).

## License

[MIT](LICENSE)
