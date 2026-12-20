import { ZeroError } from "./errors.ts";
import { readAbortSignalAborted } from "./validate.ts";

const ABORT_SIGNAL_REASON_GETTER = Object.getOwnPropertyDescriptor(
  AbortSignal.prototype,
  "reason",
)?.get as (() => unknown) | undefined;

const ABORT_SIGNAL_ANY = AbortSignal.any;
const EVENT_TARGET_ADD_LISTENER = EventTarget.prototype.addEventListener;
const EVENT_TARGET_REMOVE_LISTENER = EventTarget.prototype.removeEventListener;

/** Defensively reads `AbortSignal.reason` via the prototype getter without throwing. */
function tryReadAbortSignalReason(
  signal: AbortSignal,
): { readonly ok: true; readonly reason: unknown } | { readonly ok: false } {
  try {
    const reason: unknown = ABORT_SIGNAL_REASON_GETTER
      ? ABORT_SIGNAL_REASON_GETTER.call(signal)
      : signal.reason;
    return { ok: true, reason };
  } catch {
    return { ok: false };
  }
}

/**
 * Subscribes a single-shot callback for genuine aborts of `signal` and returns an idempotent disposer.
 * Creates an isolated dependent signal via `AbortSignal.any([signal])` so propagation follows
 * `AbortSignal`'s internal abort algorithms rather than `signal`'s public event listener chain
 * (immune to `stopImmediatePropagation()` and synthetic `dispatchEvent(new Event("abort"))`).
 */
function addAbortListenerOnce(
  signal: AbortSignal,
  listener: () => void,
): () => void {
  let target: AbortSignal | null = ABORT_SIGNAL_ANY.call(AbortSignal, [signal]);

  const detach = (): void => {
    const currentTarget = target;
    if (currentTarget === null) {
      return;
    }
    target = null;
    try {
      EVENT_TARGET_REMOVE_LISTENER.call(currentTarget, "abort", onAbort);
    } catch {
      // Best-effort listener cleanup.
    }
  };

  const onAbort = (): void => {
    if (target === null) {
      return;
    }
    detach();
    listener();
  };

  EVENT_TARGET_ADD_LISTENER.call(target, "abort", onAbort);
  return detach;
}

/**
 * Encapsulates a single `host.start()` attempt's cancellation signal bridging,
 * `host.shutdown()` preemption, external listener disposal, and canonical `START_ABORTED` attribution.
 */
export interface StartCancellation {
  /** Combined `AbortSignal` passed to static `onStart(signal)` hooks. */
  readonly signal: AbortSignal;

  /** Marks startup as preempted by `host.shutdown()` and aborts `signal` synchronously without throwing. */
  interruptByShutdown(): void;

  /** Reports whether `host.shutdown()` has preempted this startup attempt. */
  isShutdownInterrupted(): boolean;

  /** Reports whether startup has been aborted by either `host.shutdown()` or the external start signal. */
  isAborted(): boolean;

  /**
   * Resolves the canonical error emitted on `static:start:end` and returned on hook failure/skip.
   * Captures `hookThrew` / `hookError` so a subsequent microtask-gap `shutdown()` preemption
   * still preserves the original throw as `cause`.
   * Reuses the same `START_ABORTED` instance when attribution matches, avoiding self-referencing `cause`.
   */
  resolveUnitError(hookThrew: boolean, hookError: unknown): unknown;

  /** Resolves the final `START_ABORTED` error rejecting `start()` when preempted by `host.shutdown()`. */
  resolveShutdownAbortError(): ZeroError<"START_ABORTED">;

  /**
   * Synchronously performs the final external-signal check right before committing `"running"`
   * and always disposes the external abort bridge.
   */
  finalizeBeforeCommit(
    canCommit: boolean,
  ): ZeroError<"START_ABORTED"> | undefined;

  /** Idempotently detaches the external abort bridge and releases signal/controller references. */
  dispose(): void;
}

function createShutdownAbortError(cause?: {
  readonly value: unknown;
}): ZeroError<"START_ABORTED"> {
  return new ZeroError(
    "START_ABORTED",
    "Host start() was aborted by shutdown().",
    cause !== undefined
      ? { cause: cause.value, details: { reason: "shutdown" } }
      : { details: { reason: "shutdown" } },
  );
}

/**
 * Creates a single-use `StartCancellation` coordinator for one `host.start(options?)` invocation.
 * Assumes `initialUserSignal` has already passed `validateSignalOptions()`.
 */
export function createStartCancellation(
  initialUserSignal?: AbortSignal,
): StartCancellation {
  let userSignal: AbortSignal | undefined = initialUserSignal;
  let controller: AbortController | null = new AbortController();
  const signal = controller.signal;
  let detachUserAbort: (() => void) | null = null;
  let shutdownAbortError: ZeroError<"START_ABORTED"> | null = null;
  let shutdownAbortResult: ZeroError<"START_ABORTED"> | undefined;
  let lastHookThrew = false;
  let lastHookError: unknown;

  if (initialUserSignal !== undefined) {
    if (readAbortSignalAborted(initialUserSignal)) {
      const reasonResult = tryReadAbortSignalReason(initialUserSignal);
      controller.abort(reasonResult.ok ? reasonResult.reason : undefined);
    } else {
      const activeController = controller;
      const sig = initialUserSignal;
      detachUserAbort = addAbortListenerOnce(sig, () => {
        const reasonResult = tryReadAbortSignalReason(sig);
        activeController.abort(
          reasonResult.ok ? reasonResult.reason : undefined,
        );
      });
    }
  }

  const isUserSignalAborted = (): boolean =>
    userSignal !== undefined && readAbortSignalAborted(userSignal);

  const buildShutdownAbortError = (
    hookThrew: boolean,
    hookError: unknown,
  ): ZeroError<"START_ABORTED"> => {
    const base = shutdownAbortError ?? createShutdownAbortError();
    if (hookThrew && !Object.is(hookError, base)) {
      return createShutdownAbortError({ value: hookError });
    }
    return base;
  };

  const buildSignalAbortError = (
    hookThrew: boolean,
    hookError: unknown,
  ): ZeroError<"START_ABORTED"> => {
    if (hookThrew) {
      return new ZeroError(
        "START_ABORTED",
        "Host start() was aborted by signal.",
        { cause: hookError, details: { reason: "signal" } },
      );
    }
    const reasonResult = userSignal
      ? tryReadAbortSignalReason(userSignal)
      : { ok: false as const };
    return new ZeroError(
      "START_ABORTED",
      "Host start() was aborted by signal.",
      reasonResult.ok
        ? { cause: reasonResult.reason, details: { reason: "signal" } }
        : { details: { reason: "signal" } },
    );
  };

  const dispose = (): void => {
    detachUserAbort?.();
    detachUserAbort = null;
    controller = null;
    userSignal = undefined;
  };

  return {
    signal,

    interruptByShutdown(): void {
      if (shutdownAbortError !== null) {
        return;
      }
      shutdownAbortError = createShutdownAbortError();
      // Detach external forwarding and drop references immediately once shutdown takes precedence.
      const activeController = controller;
      dispose();
      try {
        activeController?.abort(shutdownAbortError);
      } catch {
        // Never throw synchronously from shutdown(); start() handles teardown cleanly.
      }
    },

    isShutdownInterrupted(): boolean {
      return shutdownAbortError !== null;
    },

    isAborted(): boolean {
      return shutdownAbortError !== null || isUserSignalAborted();
    },

    resolveUnitError(hookThrew: boolean, hookError: unknown): unknown {
      lastHookThrew = hookThrew;
      lastHookError = hookError;
      if (shutdownAbortError !== null) {
        shutdownAbortResult = buildShutdownAbortError(hookThrew, hookError);
        return shutdownAbortResult;
      }
      if (isUserSignalAborted()) {
        return buildSignalAbortError(hookThrew, hookError);
      }
      return hookError;
    },

    resolveShutdownAbortError(): ZeroError<"START_ABORTED"> {
      shutdownAbortResult ??= buildShutdownAbortError(
        lastHookThrew,
        lastHookError,
      );
      return shutdownAbortResult;
    },

    finalizeBeforeCommit(
      canCommit: boolean,
    ): ZeroError<"START_ABORTED"> | undefined {
      try {
        if (canCommit && shutdownAbortError === null && isUserSignalAborted()) {
          return buildSignalAbortError(false, undefined);
        }
        return undefined;
      } finally {
        dispose();
      }
    },

    dispose,
  };
}
