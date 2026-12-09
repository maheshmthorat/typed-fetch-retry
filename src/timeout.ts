/**
 * `[signal, timedOut, cleanup]` for one attempt. Always call `cleanup()` when the attempt settles.
 * `timedOut()` is `true` once the per-attempt timeout fired (as opposed to a caller abort).
 */
export type CombinedSignal = [signal: AbortSignal | undefined, timedOut: () => boolean, cleanup: () => void];

/** Creates the timeout abort reason. Its `name` is `'TimeoutError'`, unlike a caller abort (`'AbortError'`). */
export function createTimeoutError(): Error {
  return Object.assign(new Error('Timed out'), { name: 'TimeoutError' });
}

/**
 * Merges the caller's signal with a per-attempt timeout signal.
 * Uses `AbortSignal.any` where available, with a listener fallback elsewhere.
 * On the fallback path the listeners are removed by `cleanup()` (no leaks).
 */
export function combineSignal(timeoutMs: number | undefined, external: AbortSignal | undefined): CombinedSignal {
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timeoutSignal: AbortSignal | undefined;
  let removeForwardListeners: (() => void) | undefined;

  if (timeoutMs !== undefined && Number.isFinite(timeoutMs)) {
    const controller = new AbortController();
    timeoutSignal = controller.signal;
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(createTimeoutError());
    }, timeoutMs);
  }

  let signal: AbortSignal | undefined = external ?? timeoutSignal;
  if (external && timeoutSignal) {
    const anySignal = (AbortSignal as { any?: (signals: AbortSignal[]) => AbortSignal }).any?.([
      external,
      timeoutSignal,
    ]);
    if (anySignal) {
      signal = anySignal;
    } else {
      const forward = new AbortController();
      const onAbort = () => forward.abort((external.aborted ? external : timeoutSignal)?.reason);
      external.addEventListener('abort', onAbort);
      timeoutSignal.addEventListener('abort', onAbort);
      removeForwardListeners = () => {
        external.removeEventListener('abort', onAbort);
        timeoutSignal?.removeEventListener('abort', onAbort);
      };
      if (external.aborted || timeoutSignal.aborted) onAbort();
      signal = forward.signal;
    }
  }

  const cleanup = (): void => {
    clearTimeout(timer); // no-op when no timer was set
    removeForwardListeners?.();
  };
  return [signal, () => timedOut, cleanup];
}

