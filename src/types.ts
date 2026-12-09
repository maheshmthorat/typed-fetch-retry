import type { FetchError } from './error.ts';

/** Jitter strategy applied to the exponential backoff ceiling. */
export type Jitter = 'full' | 'equal' | 'decorrelated' | 'none';

/** How a successful response body is parsed. `'raw'` returns the `Response` untouched. */
export type ParseAs = 'json' | 'text' | 'blob' | 'arrayBuffer' | 'raw';

/** URL query parameters. `null`/`undefined` values are skipped. */
export type QueryParams = Record<string, string | number | boolean | undefined | null>;

/** Context passed to `shouldRetry` when deciding whether to retry. */
export interface RetryContext {
  /** 1-based number of the attempt that just failed. */
  attempt: number;
  /** The error produced by the failed attempt. */
  error: FetchError<unknown>;
  /** The HTTP response, when the failure came from a response. */
  response?: Response | undefined;
}

/** Context passed to `onRetry` right before the backoff sleep. */
export interface RetryEvent extends RetryContext {
  /** Delay in ms before the next attempt. */
  delay: number;
}

/** Return `true` to retry. Replaces the default eligibility rules entirely. */
export type ShouldRetry = (ctx: RetryContext) => boolean | Promise<boolean>;

/** Called before every retry sleep. */
export type OnRetry = (ctx: RetryEvent) => void;

/** Exponential-backoff retry configuration. */
export interface RetryOptions {
  /** Total tries including the first one. `3` = first try + 2 retries, `1` disables retrying. @default 3 */
  attempts?: number;
  /** Base delay in ms the backoff ceiling grows from (`baseDelay * 2 ** attempt`). @default 300 */
  baseDelay?: number;
  /** Maximum delay in ms. Also caps `Retry-After`. @default 10000 */
  maxDelay?: number;
  /** Jitter applied to the backoff ceiling. @default 'full' */
  jitter?: Jitter;
  /** HTTP statuses eligible for retry. @default [408, 425, 429, 500, 502, 503, 504] */
  retryStatus?: readonly number[];
  /**
   * Methods eligible for retry.
   * @default ['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE'] (idempotent methods)
   */
  retryMethods?: readonly string[];
  /** Custom eligibility predicate. Never consulted after the last attempt or when the caller's signal aborted. */
  shouldRetry?: ShouldRetry;
}

/** Per-request options. Extends `RequestInit` (minus `body`, which is typed/generic here). */
export interface RequestOptions<Body = unknown> extends Omit<RequestInit, 'body'> {
  /**
   * Request body. Plain objects/arrays are `JSON.stringify`-ed with
   * `Content-Type: application/json` (unless already set); `string`, `FormData`,
   * `URLSearchParams`, `Blob` and `ArrayBuffer` pass through untouched.
   * A `ReadableStream` body is sent with `duplex: 'half'` (Node requirement) and is
   * never retried (`attempts` forced to 1), since streams are single-use.
   */
  body?: Body | BodyInit | null;
  /** Appended to the URL via `URLSearchParams`; `null`/`undefined` values are skipped. */
  query?: QueryParams;
  /** Per-attempt timeout in ms. Timed-out attempts are retried (as `TimeoutError`, `isTimeout: true`). */
  timeout?: number;
  /** Overall budget in ms across all attempts and backoff sleeps. */
  totalTimeout?: number;
  /** Retry/backoff configuration, merged over the client's defaults. */
  retry?: RetryOptions;
  /** How to parse a successful response. @default 'json' */
  parseAs?: ParseAs;
  /** Called before each retry sleep. */
  onRetry?: OnRetry;
  /** Custom `fetch` implementation (e.g. in tests or Workers). @default `globalThis.fetch` */
  fetch?: typeof fetch;
}

/** Defaults for `createFetch`. Same as `RequestOptions` minus per-call-only fields, plus `baseURL`. */
export interface ClientOptions extends Omit<RequestOptions, 'body' | 'signal' | 'method'> {
  /** Prepended to relative URLs, e.g. `'https://api.example.com/v1'`. Absolute URLs ignore it. */
  baseURL?: string;
}

/** Maps `parseAs` to the resolved value type. */
export type ParseResult<T, P extends ParseAs> = P extends 'text'
  ? string
  : P extends 'blob'
    ? Blob
    : P extends 'arrayBuffer'
      ? ArrayBuffer
      : P extends 'raw'
        ? Response
        : T;

/** The client returned by `createFetch`. Helpers treat `parseAs` as `'json'` unless `T` is given accordingly. */
export interface TypedFetchClient {
  request<T = unknown, P extends ParseAs = 'json'>(
    input: string | URL | Request,
    options?: RequestOptions<unknown> & { parseAs?: P },
  ): Promise<ParseResult<T, P>>;
  get<T = unknown>(input: string | URL | Request, options?: Omit<RequestOptions, 'body' | 'method'>): Promise<T>;
  head<T = unknown>(input: string | URL | Request, options?: Omit<RequestOptions, 'body' | 'method'>): Promise<T>;
  options<T = unknown>(input: string | URL | Request, options?: Omit<RequestOptions, 'body' | 'method'>): Promise<T>;
  post<T = unknown, B = unknown>(input: string | URL | Request, options?: RequestOptions<B>): Promise<T>;
  put<T = unknown, B = unknown>(input: string | URL | Request, options?: RequestOptions<B>): Promise<T>;
  patch<T = unknown, B = unknown>(input: string | URL | Request, options?: RequestOptions<B>): Promise<T>;
  delete<T = unknown>(input: string | URL | Request, options?: RequestOptions<unknown>): Promise<T>;
}
