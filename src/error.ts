/** Structured error thrown by every failed `typedFetch`/`createFetch` request. */
export class FetchError<TError = unknown> extends Error {
  /** HTTP status, or `0` for network failures, timeouts and aborts. */
  declare readonly status: number;
  /** HTTP status text (empty for network failures). */
  declare readonly statusText: string;
  /** Fully resolved request URL. */
  declare readonly url: string;
  /** Uppercased HTTP method. */
  declare readonly method: string;
  /** Parsed error body (JSON when possible, else text; `undefined` when empty). */
  declare readonly data: TError | undefined;
  /** Raw response, when the failure came from a response. Its body was already read into `data`. */
  declare readonly response: Response | undefined;
  /** Attempts made when this error was thrown (1-based). */
  declare readonly attempt: number;
  /** `true` when caused by `timeout`/`totalTimeout`. Then `cause.name === 'TimeoutError'` (caller aborts have `'AbortError'`). */
  declare readonly isTimeout: boolean;

  constructor(init: {
    message: string;
    url: string;
    method: string;
    status?: number;
    statusText?: string;
    data?: TError | undefined;
    response?: Response | undefined;
    attempt?: number;
    isTimeout?: boolean;
    cause?: unknown;
  }) {
    super(init.message);
    this.name = 'FetchError';
    // Copies url/method/data/response/cause (when present) onto the error, with defaults for the rest.
    Object.assign(this, { status: 0, statusText: '', attempt: 1, isTimeout: false }, init);
  }
}
