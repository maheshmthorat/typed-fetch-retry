import type { Jitter, RetryOptions } from './types.ts';

/** HTTP statuses retried by default. */
export const RETRY_STATUSES: readonly number[] = [408, 425, 429, 500, 502, 503, 504];

/** Idempotent methods retried by default. Add `'POST'`/`'PATCH'` via `retryMethods` to opt in. */
export const RETRY_METHODS: readonly string[] = ['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE'];

/** Retry options with every default applied. */
export interface ResolvedRetry {
  attempts: number;
  baseDelay: number;
  maxDelay: number;
  jitter: Jitter;
  retryStatus: readonly number[] | undefined;
  retryMethods: readonly string[] | undefined;
  shouldRetry: RetryOptions['shouldRetry'];
}

/**
 * Parses a `Retry-After` header (delta-seconds or HTTP-date) into ms from `now`.
 * Returns `undefined` when absent/unparseable; dates in the past clamp to `0`.
 */
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | undefined {
  // Header values from `Headers.get` are already trimmed of surrounding whitespace.
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  // HTTP-dates start with a weekday name. Anything else starting with a digit/sign
  // ('1.5', '-3', ...) is invalid — reject it instead of letting Date.parse coerce it
  // to a past date, which would (wrongly) mean "retry immediately" (0 ms).
  if (!/^[a-z]/i.test(value)) return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : Math.max(0, time - now);
}

/**
 * Backoff delay after the attempt at `attempt` (0-based) failed.
 * Ceiling is `min(maxDelay, baseDelay * 2 ** attempt)`, then jitter is applied:
 * `full` → `random * ceiling`, `equal` → `ceiling/2 + random * ceiling/2`,
 * `decorrelated` → `min(maxDelay, baseDelay + random * (prevDelay * 3 - baseDelay))`, `none` → ceiling.
 * `prevDelay` is the previous delay (decorrelated only); `random` is injectable for tests.
 */
export function computeDelay(
  attempt: number,
  baseDelay: number,
  maxDelay: number,
  jitter: Jitter,
  prevDelay?: number,
  random: () => number = Math.random,
): number {
  const ceiling = Math.min(maxDelay, baseDelay * 2 ** attempt);
  switch (jitter) {
    case 'none':
      return ceiling;
    case 'equal':
      return ceiling / 2 + (random() * ceiling) / 2;
    case 'decorrelated': {
      const prev = prevDelay ?? baseDelay;
      return Math.min(maxDelay, baseDelay + random() * Math.max(0, prev * 3 - baseDelay));
    }
    default: // 'full'
      return random() * ceiling;
  }
}

