/** Machine-readable error codes raised by `@escyezi/zero` Layer 2 event buses. */
export type EventBusErrorCode = "LISTENER_FAILED";

/** Structured diagnostic record for a single failed event listener. */
export interface EventListenerFailure {
  readonly event: string;
  readonly listenerIndex: number;
  readonly owner: string;
  readonly error: unknown;
}

/** Optional diagnostic metadata attached to an `EventBusError`. */
export interface EventBusErrorOptions {
  readonly event?: string;
  readonly failures?: readonly EventListenerFailure[];
  readonly cause?: unknown;
}

const EMPTY_FAILURES: readonly EventListenerFailure[] = Object.freeze([]);

function freezeFailure(failure: EventListenerFailure): EventListenerFailure {
  return Object.freeze({
    event: failure.event,
    listenerIndex: failure.listenerIndex,
    owner: failure.owner,
    error: failure.error,
  });
}

function freezeFailures(
  failures: readonly unknown[],
): readonly EventListenerFailure[] {
  const frozen: EventListenerFailure[] = [];
  for (let i = 0; i < failures.length; i++) {
    if (!(i in failures)) {
      continue;
    }
    const item = failures[i];
    if (typeof item !== "object" || item === null) {
      continue;
    }
    frozen.push(freezeFailure(item as EventListenerFailure));
  }
  return frozen.length === 0 ? EMPTY_FAILURES : Object.freeze(frozen);
}

function formatErrorSummary(error: unknown): string {
  try {
    if (error instanceof Error) {
      const summary = error.message || error.name;
      return typeof summary === "string" ? summary : String(summary);
    }
    return String(error);
  } catch {
    return "[unprintable error]";
  }
}

/**
 * Structured error raised by `@escyezi/zero` Layer 2 event buses when one or more
 * listeners fail during `emit()` and no `onError` handler is active.
 */
export class EventBusError<
  C extends EventBusErrorCode = EventBusErrorCode,
> extends Error {
  readonly code: C;
  declare readonly event?: string;
  readonly failures: readonly EventListenerFailure[];

  constructor(code: C, message: string, options?: EventBusErrorOptions) {
    const hasOptions = typeof options === "object" && options !== null;
    const hasCause = hasOptions && "cause" in options;
    super(message, hasCause ? { cause: options.cause } : undefined);
    this.name = "EventBusError";
    this.code = code;
    if (hasOptions) {
      const event = options.event;
      if (event !== undefined) {
        this.event = event;
      }
      const rawFailures = options.failures;
      this.failures = Array.isArray(rawFailures)
        ? freezeFailures(rawFailures)
        : EMPTY_FAILURES;
    } else {
      this.failures = EMPTY_FAILURES;
    }
  }

  /** Type guard narrowing `code` to a specific `EventBusErrorCode`. */
  is<K extends EventBusErrorCode>(code: K): this is EventBusError<K> {
    return (this.code as EventBusErrorCode) === code;
  }
}

/** Creates a `LISTENER_FAILED` error preserving event name, frozen failure list, and primary cause. */
export function createListenerFailedError(
  event: string,
  failures: readonly EventListenerFailure[],
): EventBusError<"LISTENER_FAILED"> {
  const details = failures
    .map(
      (failure) =>
        `listener #${failure.listenerIndex} (owner "${failure.owner}"): ${formatErrorSummary(failure.error)}`,
    )
    .join("; ");
  return new EventBusError(
    "LISTENER_FAILED",
    `Event "${event}" failed in ${failures.length} listener${failures.length === 1 ? "" : "s"}: ${details}.`,
    {
      event,
      failures,
      cause: failures[0]!.error,
    },
  );
}
