/**
 * `typed-fetch-retry` — a type-safe, zero-dependency wrapper over native `fetch`
 * with exponential-backoff retries, jitter, per-attempt/total timeouts and
 * structured errors. Runs in Node 20+, Bun, Deno, Workers and modern browsers.
 */
export { createFetch, typedFetch } from './client.ts';
export { FetchError } from './error.ts';
export type {
  ClientOptions,
  Jitter,
  OnRetry,
  ParseAs,
  ParseResult,
  QueryParams,
  RequestOptions,
  RetryContext,
  RetryEvent,
  RetryOptions,
  ShouldRetry,
  TypedFetchClient,
} from './types.ts';
