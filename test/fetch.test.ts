import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { createFetch, FetchError, typedFetch } from '../src/index.ts';
import { computeDelay, parseRetryAfter } from '../src/retry.ts';
import type { RetryEvent } from '../src/types.ts';

const realFetch = globalThis.fetch;
const URL_ = 'https://api.example.com/things';

type Handler = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

interface Call {
  url: string;
  init: RequestInit | undefined;
}

let calls: Call[] = [];

function install(handler: Handler): void {
  calls = [];
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return handler(input, init);
  }) as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

/** A fetch that never settles until its signal aborts, rejecting with the abort reason. */
const hang: Handler = (_input, init) =>
  new Promise<Response>((_resolve, reject) => {
    const { signal } = init ?? {};
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });

const causeOf = (error: unknown): { name?: string } => (error as FetchError).cause as { name?: string };

// ---------------------------------------------------------------- backoff units

describe('computeDelay', () => {
  // Signature: (attempt, baseDelay, maxDelay, jitter, prevDelay?, random?)
  it("'none' is a deterministic exponential ceiling", () => {
    assert.equal(computeDelay(0, 100, 10_000, 'none'), 100);
    assert.equal(computeDelay(2, 100, 10_000, 'none'), 400);
    assert.equal(computeDelay(20, 100, 10_000, 'none'), 10_000); // capped by maxDelay
  });

  it("'full' stays within [0, ceiling]", () => {
    assert.equal(computeDelay(2, 100, 10_000, 'full', undefined, () => 0), 0);
    const atMax = computeDelay(2, 100, 10_000, 'full', undefined, () => 0.999);
    assert.ok(atMax > 0 && atMax <= 400, `got ${atMax}`);
  });

  it("'equal' stays within [ceiling/2, ceiling]", () => {
    assert.equal(computeDelay(2, 100, 10_000, 'equal', undefined, () => 0), 200);
    const atMax = computeDelay(2, 100, 10_000, 'equal', undefined, () => 0.999);
    assert.ok(atMax >= 200 && atMax <= 400, `got ${atMax}`);
  });

  it("'decorrelated' grows from prevDelay and respects maxDelay", () => {
    assert.equal(computeDelay(0, 100, 10_000, 'decorrelated', undefined, () => 0), 100);
    const grown = computeDelay(3, 100, 10_000, 'decorrelated', 1000, () => 0.5);
    assert.equal(grown, 100 + 0.5 * (3000 - 100));
    const capped = computeDelay(3, 100, 10_000, 'decorrelated', 1e9, () => 0.999);
    assert.equal(capped, 10_000);
  });
});

describe('parseRetryAfter', () => {
  it('parses delta-seconds', () => {
    assert.equal(parseRetryAfter('2'), 2000);
    assert.equal(parseRetryAfter('0'), 0);
  });

  it('parses HTTP-dates relative to now, clamping past dates to 0', () => {
    const now = Date.now();
    const soon = parseRetryAfter(new Date(now + 3000).toUTCString(), now);
    assert.ok(soon !== undefined && soon >= 2000 && soon <= 3000, `got ${soon}`);
    assert.equal(parseRetryAfter(new Date(now - 3000).toUTCString(), now), 0);
  });

  it('returns undefined for missing/invalid values', () => {
    assert.equal(parseRetryAfter(null), undefined);
    assert.equal(parseRetryAfter(''), undefined);
    assert.equal(parseRetryAfter('soon'), undefined);
  });

  it('rejects invalid delta-seconds instead of coercing them to 0', () => {
    // Date.parse would happily parse these as past dates (-> 0 = "retry now"); they must fall back.
    assert.equal(parseRetryAfter('1.5'), undefined);
    assert.equal(parseRetryAfter('-3'), undefined);
    assert.equal(parseRetryAfter('2.0'), undefined);
    assert.equal(parseRetryAfter('1e3'), undefined);
  });
});

// ---------------------------------------------------------------- retry behaviour

describe('retries', () => {
  const fast = { attempts: 3, baseDelay: 1, maxDelay: 5, jitter: 'none' as const };

  it('retries a GET on 503 until it succeeds', async () => {
    let n = 0;
    install(async () => (++n < 3 ? json({ error: 'busy' }, 503) : json({ ok: true })));
    const data = await typedFetch<{ ok: boolean }>(URL_, { retry: fast });
    assert.deepEqual(data, { ok: true });
    assert.equal(calls.length, 3);
  });

  it('does not retry non-idempotent POST by default, but does when opted in via retryMethods', async () => {
    install(async () => json({ error: 'busy' }, 503));
    await assert.rejects(typedFetch(URL_, { method: 'POST', retry: fast }), (err: unknown) => {
      assert.ok(err instanceof FetchError);
      assert.equal((err as FetchError).status, 503);
      return true;
    });
    assert.equal(calls.length, 1);

    await assert.rejects(
      typedFetch(URL_, { method: 'POST', retry: { ...fast, retryMethods: ['GET', 'POST'] } }),
      FetchError,
    );
    assert.equal(calls.length, 4); // 1 + 3 attempts
  });

  it('retries transient network errors', async () => {
    let n = 0;
    install(async () => {
      if (++n < 3) throw new TypeError('fetch failed');
      return json({ recovered: true });
    });
    const data = await typedFetch<{ recovered: boolean }>(URL_, { retry: fast });
    assert.deepEqual(data, { recovered: true });
    assert.equal(calls.length, 3);
  });

  it('does not retry programming errors thrown by a custom fetch (only network TypeErrors)', async () => {
    install(async () => {
      throw new RangeError('bug in fetch implementation');
    });
    await assert.rejects(
      typedFetch(URL_, { retry: { attempts: 3, baseDelay: 1, maxDelay: 5, jitter: 'none' } }),
      (err: unknown) => {
        assert.ok(err instanceof FetchError);
        const e = err as FetchError;
        assert.equal(e.status, 0);
        assert.ok(e.cause instanceof RangeError);
        return true;
      },
    );
    assert.equal(calls.length, 1);
  });

  it('stream bodies are sent once with duplex and never retried (real 503 surfaces)', async () => {
    install(async () => json({ error: 'busy' }, 503));
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('chunk'));
        c.close();
      },
    });
    await assert.rejects(
      typedFetch(URL_, {
        method: 'PUT',
        body: stream,
        retry: { attempts: 3, baseDelay: 1, maxDelay: 5, jitter: 'none' },
      }),
      (err: unknown) => {
        assert.ok(err instanceof FetchError);
        assert.equal((err as FetchError).status, 503);
        return true;
      },
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.init?.body, stream);
    assert.equal((calls[0]?.init as unknown as { duplex?: string }).duplex, 'half');
  });

  it('falls back to normal backoff for an invalid Retry-After', async () => {
    let n = 0;
    const delays: number[] = [];
    install(async () => (++n === 1 ? json({}, 503, { 'retry-after': '1.5' }) : json({ ok: true })));
    await typedFetch(URL_, {
      retry: { attempts: 2, baseDelay: 7, maxDelay: 100, jitter: 'none' },
      onRetry: ({ delay }) => delays.push(delay),
    });
    assert.deepEqual(delays, [7]); // computed backoff, not 0
    assert.equal(calls.length, 2);
  });

  it('honors Retry-After on 429/503, capped by maxDelay', async () => {
    let n = 0;
    const delays: number[] = [];
    install(async () => (++n === 1 ? json({}, 429, { 'retry-after': '120' }) : json({ ok: 1 })));
    const events: RetryEvent[] = [];
    await typedFetch(URL_, {
      retry: { ...fast, maxDelay: 5 },
      onRetry: (e) => {
        delays.push(e.delay);
        events.push(e);
      },
    });
    assert.deepEqual(delays, [5]); // 120s capped to maxDelay
    assert.equal(events[0]?.attempt, 1);
    assert.equal(events[0]?.error.status, 429);
    assert.equal(calls.length, 2);
  });

  it('custom shouldRetry replaces the default rules (retry a 400)', async () => {
    let n = 0;
    install(async () => (++n === 1 ? json({ error: 'bad' }, 400) : json({ ok: true })));
    const data = await typedFetch<{ ok: boolean }>(URL_, {
      retry: {
        ...fast,
        shouldRetry: ({ error }) => error.status === 400,
      },
    });
    assert.deepEqual(data, { ok: true });
    assert.equal(calls.length, 2);
  });

  it('custom shouldRetry can also veto a normally-retryable status', async () => {
    install(async () => json({ error: 'busy' }, 503));
    await assert.rejects(
      typedFetch(URL_, { retry: { ...fast, shouldRetry: () => false } }),
      FetchError,
    );
    assert.equal(calls.length, 1);
  });
});

// ---------------------------------------------------------------- timeout vs abort

describe('timeouts and aborts', () => {
  it('per-attempt timeout throws a FetchError marked isTimeout with a TimeoutError cause', async () => {
    install(hang);
    await assert.rejects(typedFetch(URL_, { timeout: 15, retry: { attempts: 1 } }), (err: unknown) => {
      assert.ok(err instanceof FetchError);
      const e = err as FetchError;
      assert.equal(e.isTimeout, true);
      assert.equal(e.status, 0);
      assert.equal(causeOf(e).name, 'TimeoutError');
      return true;
    });
    assert.equal(calls.length, 1);
  });

  it('a timed-out attempt is retried', async () => {
    let n = 0;
    install(async (input, init) => {
      if (++n === 1) return hang(input, init);
      return json({ ok: true });
    });
    const data = await typedFetch<{ ok: boolean }>(URL_, {
      timeout: 10,
      retry: { attempts: 2, baseDelay: 1, maxDelay: 5, jitter: 'none' },
    });
    assert.deepEqual(data, { ok: true });
    assert.equal(calls.length, 2);
  });

  it('caller abort is not a timeout, is never retried, and keeps the AbortError cause', async () => {
    install(hang);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10);
    await assert.rejects(
      typedFetch(URL_, {
        signal: controller.signal,
        timeout: 60_000,
        retry: { attempts: 3, baseDelay: 1, maxDelay: 5, jitter: 'none' },
      }),
      (err: unknown) => {
        assert.ok(err instanceof FetchError);
        const e = err as FetchError;
        assert.equal(e.isTimeout, false);
        assert.equal(causeOf(e).name, 'AbortError');
        return true;
      },
    );
    assert.equal(calls.length, 1);
  });

  it('a pre-aborted caller signal rejects with AbortError and is never retried', async () => {
    install(hang);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(typedFetch(URL_, { signal: controller.signal }), (err: unknown) => {
      assert.ok(err instanceof FetchError);
      assert.equal((err as FetchError).isTimeout, false);
      assert.equal(causeOf(err).name, 'AbortError');
      return true;
    });
    assert.equal(calls.length, 1);
  });

  it('aborting during a backoff sleep stops retrying', async () => {
    install(async () => json({ error: 'busy' }, 503));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10);
    await assert.rejects(
      typedFetch(URL_, {
        signal: controller.signal,
        retry: { attempts: 3, baseDelay: 5_000, maxDelay: 5_000, jitter: 'none' },
      }),
      (err: unknown) => {
        assert.ok(err instanceof FetchError);
        assert.equal(causeOf(err).name, 'AbortError');
        return true;
      },
    );
    assert.equal(calls.length, 1);
  });

  it('a timeout while the body downloads is retryable and marked isTimeout (not "Invalid response")', async () => {
    // A response whose body stalls forever until the signal aborts (errors the stream then).
    const stalled = (init?: RequestInit): Response => {
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
        },
      });
      init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), { once: true });
      return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
    };

    let n = 0;
    install(async (_input, init) => (++n === 1 ? stalled(init) : json({ ok: true })));
    const data = await typedFetch<{ ok: boolean }>(URL_, {
      timeout: 20,
      retry: { attempts: 2, baseDelay: 1, maxDelay: 5, jitter: 'none' },
    });
    assert.deepEqual(data, { ok: true });
    assert.equal(calls.length, 2);

    install(async (_input, init) => stalled(init));
    await assert.rejects(typedFetch(URL_, { timeout: 15, retry: { attempts: 1 } }), (err: unknown) => {
      assert.ok(err instanceof FetchError);
      const e = err as FetchError;
      assert.equal(e.isTimeout, true);
      assert.equal(e.status, 200);
      assert.equal(causeOf(e).name, 'TimeoutError');
      return true;
    });
  });

  it('totalTimeout bounds all attempts and sleeps, surfacing as a timeout', async () => {
    install(async () => {
      throw new TypeError('fetch failed');
    });
    await assert.rejects(
      typedFetch(URL_, {
        totalTimeout: 25,
        retry: { attempts: 3, baseDelay: 500, maxDelay: 500, jitter: 'none' },
      }),
      (err: unknown) => {
        assert.ok(err instanceof FetchError);
        assert.equal((err as FetchError).isTimeout, true);
        return true;
      },
    );
    assert.ok(calls.length >= 1 && calls.length <= 3, `calls=${calls.length}`);
  });
});

// ---------------------------------------------------------------- parsing & errors

describe('response parsing and errors', () => {
  it('204 No Content resolves to undefined for JSON', async () => {
    install(async () => new Response(null, { status: 204 }));
    assert.equal(await typedFetch(URL_), undefined);
    assert.equal(calls.length, 1);
  });

  it('an empty 200 body resolves to undefined for JSON', async () => {
    install(async () => new Response('', { status: 200 }));
    assert.equal(await typedFetch(URL_), undefined);
  });

  it("parseAs: 'text' returns the body as a string", async () => {
    install(async () => new Response('hello', { status: 200 }));
    assert.equal(await typedFetch(URL_, { parseAs: 'text' }), 'hello');
  });

  it("parseAs: 'raw' returns the Response untouched", async () => {
    install(async () => json({ ok: true }));
    const res = await typedFetch(URL_, { parseAs: 'raw' });
    assert.ok(res instanceof Response);
    assert.deepEqual(await res.json(), { ok: true });
  });

  it('invalid JSON on a 200 throws a FetchError carrying the response, without retrying', async () => {
    install(async () => new Response('not-json', { status: 200 }));
    await assert.rejects(
      typedFetch(URL_, { retry: { attempts: 3, baseDelay: 1, maxDelay: 5, jitter: 'none' } }),
      (err: unknown) => {
        assert.ok(err instanceof FetchError);
        assert.equal((err as FetchError).status, 200);
        return true;
      },
    );
    assert.equal(calls.length, 1);
  });

  it('throws a typed FetchError with the parsed error payload (no retry on 400)', async () => {
    install(async () => json({ error: 'invalid_email', code: 42 }, 400));
    interface ApiError {
      error: string;
      code: number;
    }
    await assert.rejects(
      typedFetch(URL_, { method: 'POST', retry: { attempts: 3, baseDelay: 1, maxDelay: 5 } }),
      (err: unknown) => {
        assert.ok(err instanceof FetchError);
        const e = err as FetchError<ApiError>;
        assert.equal(e.status, 400);
        assert.equal(e.method, 'POST');
        assert.equal(e.url, URL_);
        assert.equal(e.attempt, 1);
        assert.deepEqual(e.data, { error: 'invalid_email', code: 42 });
        assert.equal(e.response?.status, 400);
        return true;
      },
    );
    assert.equal(calls.length, 1);
  });

  it('non-JSON error bodies surface as raw text in `data`', async () => {
    install(async () => new Response('boom', { status: 500 }));
    await assert.rejects(
      typedFetch(URL_, { retry: { attempts: 1 } }),
      (err: unknown) => {
        assert.equal((err as FetchError).data, 'boom');
        return true;
      },
    );
  });
});

// ---------------------------------------------------------------- client & helpers

describe('createFetch client', () => {
  it('joins baseURL + path, applies default headers, and serializes JSON bodies', async () => {
    install(async () => json({ id: '1', email: 'dev@example.com' }, 201));
    const api = createFetch({
      baseURL: 'https://api.example.com/v1/',
      headers: { Authorization: 'Bearer token' },
    });
    const created = await api.post<{ id: string; email: string }, { email: string }>('/users', {
      body: { email: 'dev@example.com' },
      query: { notify: true, skip: undefined, also: null },
    });
    assert.deepEqual(created, { id: '1', email: 'dev@example.com' });
    assert.equal(calls[0]?.url, 'https://api.example.com/v1/users?notify=true');
    const init = calls[0]?.init;
    assert.equal(init?.method, 'POST');
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('authorization'), 'Bearer token');
    assert.equal(headers.get('content-type'), 'application/json');
    assert.equal(init?.body, JSON.stringify({ email: 'dev@example.com' }));
  });

  it('request() honors client defaults; per-request headers/query win', async () => {
    install(async () => json({ ok: true }));
    const api = createFetch({
      baseURL: 'https://api.example.com',
      headers: { 'x-env': 'prod', 'x-keep': '1' },
      query: { v: '1' },
    });
    await api.request('/ping', { headers: { 'x-env': 'dev' }, query: { debug: true } });
    assert.equal(calls[0]?.url, 'https://api.example.com/ping?v=1&debug=true');
    const headers = new Headers(calls[0]?.init?.headers);
    assert.equal(headers.get('x-env'), 'dev');
    assert.equal(headers.get('x-keep'), '1');
  });

  it('does not override an explicit Content-Type when serializing a JSON body', async () => {
    install(async () => json({ ok: true }));
    const api = createFetch({ baseURL: 'https://api.example.com' });
    await api.post('/x', { body: { a: 1 }, headers: { 'content-type': 'application/vnd.api+json' } });
    assert.equal(new Headers(calls[0]?.init?.headers).get('content-type'), 'application/vnd.api+json');
  });

  it('passes FormData through untouched and leaves Content-Type unset', async () => {
    install(async () => json({ ok: true }));
    const api = createFetch({ baseURL: 'https://api.example.com' });
    const form = new FormData();
    form.set('file', new Blob(['data']), 'a.txt');
    form.set('name', 'a');
    await api.post('/upload', { body: form });
    assert.equal(calls[0]?.init?.body, form);
    assert.equal(new Headers(calls[0]?.init?.headers).get('content-type'), null);
  });

  it('GET helper performs a typed GET with query params', async () => {
    install(async () => json([{ id: '1' }, { id: '2' }]));
    const api = createFetch({ baseURL: 'https://api.example.com' });
    const list = await api.get<{ id: string }[]>('/items', { query: { page: 2 } });
    assert.equal(list.length, 2);
    assert.equal(calls[0]?.init?.method, 'GET');
    assert.equal(calls[0]?.url, 'https://api.example.com/items?page=2');
  });

  it('delete/head/options helpers exist and call with the right methods', async () => {
    install(async () => json({}));
    const api = createFetch({ baseURL: 'https://api.example.com' });
    await api.delete('/a');
    await api.head('/b');
    await api.options('/c');
    assert.deepEqual(
      calls.map((c) => c.init?.method),
      ['DELETE', 'HEAD', 'OPTIONS'],
    );
  });

  it('a Request input body is buffered and replayed (no duplex error, retryable)', async () => {
    install(async () => json({ ok: true }));
    const req = new Request(URL_, { method: 'POST', body: 'hi' });
    await typedFetch(req);
    assert.equal(calls[0]?.init?.method, 'POST');
    const sent = calls[0]?.init?.body;
    assert.ok(sent instanceof ArrayBuffer);
    assert.equal(new TextDecoder().decode(sent), 'hi');
  });

  it('absolute URLs work even when baseURL is relative', async () => {
    install(async () => json({ ok: true }));
    const api = createFetch({ baseURL: '/api' });
    await api.get('https://other.example.com/x');
    assert.equal(calls[0]?.url, 'https://other.example.com/x');
  });

  it('absolute URLs ignore baseURL; relative URLs without baseURL stay relative', async () => {
    install(async () => json({ ok: true }));
    const api = createFetch({ baseURL: 'https://api.example.com/v1' });
    await api.get('https://other.example.com/x');
    assert.equal(calls[0]?.url, 'https://other.example.com/x');
    await typedFetch('/local?already=1', { query: { q: 'a b' } });
    assert.equal(calls[1]?.url, '/local?already=1&q=a+b');
  });

  it('client-level onRetry/retry defaults apply to helpers', async () => {
    let n = 0;
    const attempts: number[] = [];
    install(async () => (++n < 2 ? json({}, 500) : json({ ok: true })));
    const api = createFetch({
      baseURL: 'https://api.example.com',
      retry: { attempts: 2, baseDelay: 1, maxDelay: 5, jitter: 'none' },
      onRetry: ({ attempt }) => attempts.push(attempt),
    });
    const data = await api.get<{ ok: boolean }>('/flaky');
    assert.deepEqual(data, { ok: true });
    assert.deepEqual(attempts, [1]);
  });
});
