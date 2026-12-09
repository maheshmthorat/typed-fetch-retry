import { FetchError } from './error.ts';
import {
  computeDelay,
  parseRetryAfter,
  RETRY_METHODS,
  RETRY_STATUSES,
  type ResolvedRetry,
} from './retry.ts';
import { combineSignal, createTimeoutError } from './timeout.ts';
import type {
  ClientOptions,
  ParseAs,
  ParseResult,
  QueryParams,
  RequestOptions,
  TypedFetchClient,
} from './types.ts';

async function execute<T>(
  defaults: ClientOptions,
  input: string | URL | Request,
  options: RequestOptions<unknown>,
): Promise<T> {
  const isRequest = input instanceof Request;
  const method = (options.method ?? (isRequest ? input.method : 'GET')).toUpperCase();
  const query: QueryParams | undefined =
    defaults.query || options.query ? { ...defaults.query, ...options.query } : undefined;

  // Resolve the URL: string-join a relative input onto baseURL (a leading '/' must not drop
  // the base path, e.g. '/v1'), parse it against a dummy origin when relative (so relative
  // URLs keep working outside browsers), then apply query params. Malformed URLs throw a
  // `TypeError`, exactly like native fetch. (`x.invalid` is a reserved TLD that never resolves.)
  const rawInput = isRequest ? input.url : String(input);
  const absolute = rawInput.includes('://') || rawInput.startsWith('//');
  const baseURL = defaults.baseURL;
  const rawUrl =
    baseURL !== undefined && !absolute ? `${baseURL.replace(/\/+$/, '')}/${rawInput.replace(/^\/+/, '')}` : rawInput;
  const urlObj = new URL(rawUrl, absolute ? baseURL : 'http://x.invalid');
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== null && value !== undefined) urlObj.searchParams.set(key, String(value));
    }
  }
  const url = urlObj.origin === 'http://x.invalid' ? urlObj.href.slice(urlObj.origin.length) : urlObj.href;

  const headers = new Headers(isRequest ? input.headers : undefined);
  for (const source of [defaults.headers, options.headers]) {
    if (source) new Headers(source).forEach((value, key) => headers.set(key, value));
  }

  // Merge once (per-request wins). Note a per-request key explicitly set to `undefined`
  // therefore overrides the client default — omit the key instead.
  const merged = { ...defaults, ...options };
  const timeout = merged.timeout;
  const deadline = merged.totalTimeout === undefined ? undefined : Date.now() + merged.totalTimeout;
  const parseAs: ParseAs = merged.parseAs ?? 'json';
  const onRetry = merged.onRetry;
  const fetchFn: typeof fetch = merged.fetch ?? fetch;
  // Merge client + per-request retry options, then apply defaults.
  const retry = { ...defaults.retry, ...options.retry } as ResolvedRetry;
  retry.attempts = Math.max(1, Math.floor(retry.attempts ?? 3));
  retry.baseDelay ??= 300;
  retry.maxDelay ??= 10_000;
  retry.jitter ??= 'full';

  // Local factory: url/method are fixed per request; attempt/cause/extras vary per site.
  // Messages stay short on purpose — url/method/status carry the detail — which keeps the bundle small.
  const err = (
    attempt: number,
    message: string,
    cause?: unknown,
    extra?: { status?: number; statusText?: string; data?: unknown; response?: Response; isTimeout?: boolean },
  ): FetchError<unknown> => new FetchError({ message, url, method, attempt, cause, ...extra });

  // Body: per-request wins; a `Request` input's own body is forwarded (first attempt only — streams are single-use).
  // Plain objects/arrays get JSON-serialized; everything else (FormData, Blob, ...) passes through.
  let body: unknown = merged.body;
  if (body === undefined && isRequest) body = input.body;
  let requestBody: BodyInit | undefined;
  if (body !== null && body !== undefined) {
    if (Array.isArray(body) || (body as { constructor?: unknown }).constructor === Object) {
      if (!headers.has('content-type')) headers.set('content-type', 'application/json');
      requestBody = JSON.stringify(body);
    } else {
      requestBody = body as BodyInit;
    }
  }

  const external = merged.signal ?? undefined;
  let prevDelay = retry.baseDelay;
  let error: FetchError<unknown> | undefined;

  for (let attempt = 1; attempt <= retry.attempts; attempt++) {
    // No pre-abort check needed: fetch rejects immediately on an aborted signal, and the
    // caller-abort break below ensures it is never retried.
    if (deadline !== undefined && Date.now() >= deadline) {
      throw err(attempt - 1, 'Timed out', createTimeoutError(), { isTimeout: true });
    }

    const attemptTimeout = Math.min(timeout ?? Infinity, deadline === undefined ? Infinity : deadline - Date.now());
    const [signal, timedOut, cleanup] = combineSignal(attemptTimeout, external);

    let retryAfterMs: number | undefined;
    try {
      // The merged spread forwards RequestInit fields (credentials, mode, cache, ...);
      // our own keys (query, timeout, retry, ...) are simply ignored by fetch, and the
      // explicit method/headers/signal/body below always win.
      const response = await fetchFn(url, {
        ...merged,
        method,
        headers,
        signal,
        body: requestBody,
      } as RequestInit);
      if (response.ok) {
        try {
          if (parseAs === 'raw') return response as T;
          if (parseAs === 'json') {
            // JSON on an empty/`204` body resolves to `undefined`.
            const text = await response.text();
            return (response.status === 204 || !text ? undefined : (JSON.parse(text) as unknown)) as T;
          }
          // Remaining modes ('text' | 'blob' | 'arrayBuffer') match Response method names.
          return (await response[parseAs]()) as T;
        } catch (caught) {
          throw err(attempt, 'Invalid response', caught, {
            status: response.status,
            response,
          });
        }
      }
      const errorText = await response.text().catch(() => '');
      let data: unknown;
      if (errorText) {
        try {
          data = JSON.parse(errorText) as unknown;
        } catch {
          data = errorText;
        }
      }
      if (response.status === 429 || response.status === 503) {
        retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
      }
      error = err(attempt, `HTTP ${response.status}`, undefined, {
        status: response.status,
        statusText: response.statusText,
        data,
        response,
      });
    } catch (caught) {
      if (caught instanceof FetchError) throw caught; // response parse failure: never retried
      const isTimeout = timedOut();
      error = err(attempt, isTimeout ? 'Timed out' : 'Request failed', caught, { isTimeout });
    } finally {
      cleanup();
    }
    if (attempt >= retry.attempts || external?.aborted) break;

    const ctx = { attempt, error, response: error.response };
    // Default eligibility: retryable method AND (timeout, network failure, or retryable status).
    // Caller aborts were already filtered out above.
    const retryable =
      retry.shouldRetry !== undefined
        ? await retry.shouldRetry(ctx)
        : (retry.retryMethods ?? RETRY_METHODS).some((m) => m.toUpperCase() === method) &&
          (error.isTimeout ||
            error.status === 0 ||
            (retry.retryStatus ?? RETRY_STATUSES).includes(error.status));
    if (!retryable) break;

    const delay =
      retryAfterMs === undefined
        ? computeDelay(attempt - 1, retry.baseDelay, retry.maxDelay, retry.jitter, prevDelay)
        : Math.min(retry.maxDelay, retryAfterMs);
    prevDelay = delay;
    onRetry?.({ ...ctx, delay });

    // Abortable backoff sleep (timer/listener always cleaned up; rejects with the abort reason).
    try {
      await new Promise<void>((resolve, reject) => {
        external?.throwIfAborted();
        const onAbort = () => {
          clearTimeout(timer);
          reject(external?.reason);
        };
        const timer = setTimeout(
          () => {
            external?.removeEventListener('abort', onAbort);
            resolve();
          },
          deadline === undefined ? delay : Math.min(delay, Math.max(0, deadline - Date.now())),
        );
        external?.addEventListener('abort', onAbort, { once: true });
      });
    } catch (caught) {
      throw err(attempt, 'Aborted', caught);
    }
  }

  // Reached only when attempts ran out on a retryable failure; `error` is set by then.
  throw error as FetchError<unknown>;
}

/**
 * One-off typed request with retries, timeouts and JSON handling.
 * Uses the defaults documented on {@link RequestOptions} (3 attempts, full jitter).
 */
export function typedFetch<T = unknown, P extends ParseAs = 'json'>(
  input: string | URL | Request,
  options?: RequestOptions<unknown> & { parseAs?: P },
): Promise<ParseResult<T, P>> {
  return execute<ParseResult<T, P>>({}, input, options ?? {});
}

/**
 * Creates a reusable client with a `baseURL`, default headers, timeout and retry policy.
 * Per-request options always win over the client defaults.
 */
export function createFetch(defaults: ClientOptions = {}): TypedFetchClient {
  const withMethod =
    (method: string) =>
    (input: string | URL | Request, options?: RequestOptions<unknown>): Promise<unknown> =>
      execute(defaults, input, { ...options, method });

  return {
    request: (input, options) => execute(defaults, input, options ?? {}),
    get: withMethod('GET'),
    post: withMethod('POST'),
    put: withMethod('PUT'),
    patch: withMethod('PATCH'),
  } as TypedFetchClient;
}
