import type { DisposeScope } from "../../layer0/index.ts";
import {
  type ValidatedScope,
  validateOptionalOptions,
  validateScope,
  validateTrimmedString,
} from "../_internal/index.ts";
import {
  createScopedList,
  type ScopedEntry,
  type ScopedList,
} from "../scoped/index.ts";
import {
  createListenerFailedError,
  type EventListenerFailure,
} from "./errors.ts";

/** String event names extracted from a typed event map (supports both `interface` and `type`). */
export type EventName<Events extends object> = Extract<keyof Events, string>;

/** Listener registered for an event. Resolved return values are ignored; returned thenables are awaited. */
export type EventListener<T> = (payload: T) => unknown;

/** Optional per-failure handler invoked in serial order when a listener throws or rejects. */
export type EventErrorHandler = (failure: EventListenerFailure) => unknown;

/** Options for creating an `EventBus`. */
export interface EventBusOptions {
  readonly onError?: EventErrorHandler;
}

/** Per-call options for `EventBus.emit()`. */
export interface EventEmitOptions {
  readonly onError?: EventErrorHandler;
}

/**
 * Subscribe and inspect view over a scoped typed event bus (hides `emit`).
 * Structurally satisfies `Versioned`.
 */
export interface EventSubscriber<Events extends object> {
  /**
   * Subscribes `listener` to `event`, bound to `scope` (`BootContext` or `MountContext`).
   * Automatically unsubscribed by entry identity on dispose.
   *
   * @throws {TypeError} When `event`, `listener`, or `scope` is invalid.
   * @throws {ZeroError} With `CONTEXT_REVOKED` when `scope` has been revoked.
   */
  on<K extends EventName<Events>>(
    scope: DisposeScope,
    event: K,
    listener: EventListener<Events[K]>,
  ): void;

  /**
   * Returns the number of currently active listeners for `event`.
   *
   * @throws {TypeError} When `event` is not a non-empty trimmed string.
   */
  listenerCount<K extends EventName<Events>>(event: K): number;

  /** Total number of active subscriptions across all events on this bus. */
  readonly size: number;

  /** Monotonic version incremented on every subscription add or detach. */
  readonly version: number;
}

/** In-memory scoped multi-topic typed event bus bound to `@escyezi/zero`'s `DisposeScope`. */
export interface EventBus<
  Events extends object,
> extends EventSubscriber<Events> {
  /**
   * Captures the current frozen listener snapshot for `event` and invokes each listener
   * serially in registration order. Never throws synchronously; all errors converge into
   * the returned `Promise` (or are isolated by the effective `onError` handler).
   *
   * Rejects with `TypeError` when `event` or `options` is invalid, or with
   * `EventBusError("LISTENER_FAILED")` when one or more listeners fail and no `onError` is active.
   */
  emit<K extends EventName<Events>>(
    event: K,
    payload: Events[K],
    options?: EventEmitOptions,
  ): Promise<void>;
}

interface EventBucket {
  readonly list: ScopedList<EventListener<unknown>>;
  pendingAdds: number;
}

function extractOnError(
  options: unknown,
  context: string,
): EventErrorHandler | undefined {
  const opts = validateOptionalOptions(options, context);
  if (opts === undefined) {
    return undefined;
  }
  const onError = opts["onError"];
  if (onError !== undefined && typeof onError !== "function") {
    throw new TypeError(`${context}: options.onError must be a function.`);
  }
  return onError as EventErrorHandler | undefined;
}

interface DisposeBridgeState {
  readonly event: string;
  readonly bucket: EventBucket;
  readonly onCommittedDetach: (event: string, bucket: EventBucket) => void;
  cleanup: (() => void) | undefined;
  committed: boolean;
  disposedInline: boolean;
}

function createDisposeBridge(
  validatedScope: ValidatedScope,
  state: DisposeBridgeState,
): DisposeScope {
  // Keep bridge construction in a separate scope so surviving DisposeScope hook closures
  // never share a lexical environment with `listener` or `scope`, and clear the single
  // state slot upon dispose or registration failure so neither buckets nor the EventBus
  // can be retained by long-lived scopes.
  let pendingScope: ValidatedScope | undefined = validatedScope;
  let pendingState: DisposeBridgeState | undefined = state;

  return {
    id: validatedScope.owner,
    onDispose(cleanup: () => void): void {
      const registerDispose = pendingScope!.registerDispose;
      let activeState: DisposeBridgeState | undefined = pendingState;
      pendingScope = undefined;
      pendingState = undefined;
      activeState!.cleanup = cleanup;
      try {
        registerDispose(() => {
          const current = activeState;
          activeState = undefined;
          if (current === undefined) {
            return;
          }
          const runCleanup = current.cleanup;
          current.cleanup = undefined;
          runCleanup!();
          if (current.committed) {
            current.onCommittedDetach(current.event, current.bucket);
          } else {
            current.disposedInline = true;
          }
        });
      } catch (error) {
        if (activeState !== undefined) {
          activeState.cleanup = undefined;
          activeState = undefined;
        }
        throw error;
      }
    },
  };
}

async function dispatchEvent<T>(
  event: string,
  entries: readonly ScopedEntry<EventListener<T>>[],
  payload: T,
  onError: EventErrorHandler | undefined,
): Promise<void> {
  let failures: EventListenerFailure[] | undefined;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const listener = entry.value;
    const owner = entry.owner;
    try {
      await listener(payload);
    } catch (error) {
      const failure: EventListenerFailure = Object.freeze({
        event,
        listenerIndex: i,
        owner,
        error,
      });
      if (onError !== undefined) {
        try {
          await onError(failure);
        } catch {
          // Isolate error handler failures so remaining listeners and the emitter are never disrupted.
        }
      } else {
        if (failures === undefined) {
          failures = [];
        }
        failures.push(failure);
      }
    }
  }

  if (failures !== undefined) {
    throw createListenerFailedError(event, failures);
  }
}

/**
 * Creates an in-memory scoped multi-topic typed event bus backed by `ScopedList`.
 *
 * @throws {TypeError} When `options` or `options.onError` is invalid.
 */
export function createEventBus<Events extends object>(
  options?: EventBusOptions,
): EventBus<Events> {
  const busOnError = extractOnError(options, "createEventBus()");
  const buckets = new Map<string, EventBucket>();
  let totalSize = 0;
  let version = 0;

  const pruneBucket = (event: string, bucket: EventBucket): void => {
    if (
      bucket.list.size === 0 &&
      bucket.pendingAdds === 0 &&
      buckets.get(event) === bucket
    ) {
      buckets.delete(event);
    }
  };

  const onCommittedDetach = (event: string, bucket: EventBucket): void => {
    totalSize -= 1;
    version += 1;
    pruneBucket(event, bucket);
  };

  return Object.freeze({
    on<K extends EventName<Events>>(
      scope: DisposeScope,
      event: K,
      listener: EventListener<Events[K]>,
    ): void {
      const validatedEvent = validateTrimmedString(
        event,
        "event",
        "EventBus.on()",
      );
      if (typeof listener !== "function") {
        throw new TypeError("EventBus.on(): listener must be a function.");
      }
      const validatedScope = validateScope(scope, "EventBus.on()");

      let bucket = buckets.get(validatedEvent);
      if (bucket === undefined) {
        bucket = {
          list: createScopedList<EventListener<unknown>>(),
          pendingAdds: 0,
        };
        buckets.set(validatedEvent, bucket);
      }

      const state: DisposeBridgeState = {
        event: validatedEvent,
        bucket,
        onCommittedDetach,
        cleanup: undefined,
        committed: false,
        disposedInline: false,
      };
      const bridgeScope = createDisposeBridge(validatedScope, state);

      bucket.pendingAdds += 1;
      try {
        bucket.list.add(bridgeScope, listener as EventListener<unknown>);
        if (!state.disposedInline) {
          state.committed = true;
          totalSize += 1;
          version += 1;
        }
      } finally {
        bucket.pendingAdds -= 1;
        pruneBucket(validatedEvent, bucket);
      }
    },

    emit<K extends EventName<Events>>(
      event: K,
      payload: Events[K],
      emitOptions?: EventEmitOptions,
    ): Promise<void> {
      let validatedEvent: string;
      let effectiveOnError: EventErrorHandler | undefined;
      try {
        validatedEvent = validateTrimmedString(
          event,
          "event",
          "EventBus.emit()",
        );
        effectiveOnError =
          extractOnError(emitOptions, "EventBus.emit()") ?? busOnError;
      } catch (error) {
        return Promise.reject(error);
      }

      const bucket = buckets.get(validatedEvent);
      if (bucket === undefined || bucket.list.size === 0) {
        return Promise.resolve();
      }

      return dispatchEvent(
        validatedEvent,
        bucket.list.entries() as readonly ScopedEntry<
          EventListener<Events[K]>
        >[],
        payload,
        effectiveOnError,
      );
    },

    listenerCount<K extends EventName<Events>>(event: K): number {
      const validatedEvent = validateTrimmedString(
        event,
        "event",
        "EventBus.listenerCount()",
      );
      return buckets.get(validatedEvent)?.list.size ?? 0;
    },

    get size(): number {
      return totalSize;
    },

    get version(): number {
      return version;
    },
  });
}
