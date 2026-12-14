import { ZeroError } from "./errors.ts";

/** Monotonic lifecycle phase of a `@escyezi/zero` Layer 1 `Host`. */
export type HostPhase =
  "created" | "booting" | "running" | "shutting_down" | "stopped";

/** Optional hooks supplied to `createHostPhaseController()`. */
export interface HostPhaseControllerOptions {
  /** Invoked synchronously immediately after every monotonic phase transition. */
  readonly onPhaseChange?: (from: HostPhase, to: HostPhase) => void;
}

/** Callbacks supplied to `HostPhaseController.runBoot()`. */
export interface BootHandlers {
  /** Executes static boot while the phase is `"booting"`. */
  readonly execute: () => Promise<void>;
  /** Invoked synchronously right after transitioning `"booting" -> "running"`. */
  readonly onSuccess?: () => void;
  /** Invoked synchronously right after transitioning `"booting" -> "stopped"` on failure. */
  readonly onFailure?: (error: unknown) => void;
}

/** Callbacks supplied to `HostPhaseController.runShutdown()`. */
export interface ShutdownHandlers {
  /** Runs synchronously after transitioning `"created" -> "stopped"` before boot. */
  readonly onCreated?: () => void;
  /** Runs two-phase teardown when shutting down from `"running"`. */
  readonly teardown: () => Promise<void>;
  /** Runs synchronously right after transitioning `"shutting_down" -> "stopped"` and clearing in-flight state. */
  readonly onStopped?: () => void;
}

/**
 * Monotonic phase state machine, synchronous plugin/observer re-entrancy guards,
 * and in-flight shutdown deduplicator governing all public operations on a Layer 1 `Host`.
 */
export interface HostPhaseController {
  /** Returns the current monotonic lifecycle phase. */
  phase(): HostPhase;

  /**
   * Executes a host observer callback (`onEvent` / `onEventError`) under the observer guard,
   * blocking `boot`, `mount`, `mountAll`, `unmount`, `use`, `tryUse`, and `shutdown`
   * with `REENTRANT_OPERATION` while allowing pure inspection methods (`phase`, `mountedPlugins`, `inspect`).
   */
  runObserver(fn: () => void): void;

  /**
   * Transitions `"created" -> "booting"`, awaits `execute`, and settles to `"running"` on success
   * or `"stopped"` on failure. Always returns a Promise and never throws synchronously.
   */
  runBoot(handlers: BootHandlers): Promise<void>;

  /**
   * Guards a synchronous mutating host operation (`mount`, `mountAll`, `unmount`) in `"running"`,
   * rejecting observer re-entrancy (`REENTRANT_OPERATION`), non-running phases (`INVALID_PHASE`),
   * and nested sync plugin re-entrancy (`REENTRANT_OPERATION`).
   */
  runSyncMutation<T>(operation: string, fn: () => T): T;

  /**
   * Guards a synchronous service read operation (`use`, `tryUse`) in `"running"`,
   * rejecting observer callbacks (`REENTRANT_OPERATION`) while allowing nested reads
   * during sync plugin callbacks and blocking mutating or shutdown re-entrancy triggered by
   * hostile descriptor getters.
   */
  runSyncRead<T>(operation: string, fn: () => T): T;

  /**
   * Orchestrates phase transitions and Promise deduplication for `shutdown()`:
   * - inside an observer callback rejects with `REENTRANT_OPERATION`;
   * - `"stopped"` resolves idempotently;
   * - `"created"` transitions synchronously to `"stopped"`, runs `onCreated`, and resolves;
   * - `"booting"` rejects with `INVALID_PHASE`;
   * - `"shutting_down"` shares the in-flight Promise;
   * - `"running"` while synchronously busy rejects with `REENTRANT_OPERATION`;
   * - `"running"` transitions synchronously to `"shutting_down"`, establishes the shared Promise
   *   before running `teardown`, transitions to `"stopped"`, runs `onStopped`, and settles.
   */
  runShutdown(handlers: ShutdownHandlers): Promise<void>;
}

/** Creates an isolated `HostPhaseController` starting in `"created"`. */
export function createHostPhaseController(
  options?: HostPhaseControllerOptions,
): HostPhaseController {
  let currentPhase: HostPhase = "created";
  let syncBusy = false;
  let observerDepth = 0;
  let inFlightShutdown: Promise<void> | null = null;

  const observerReentrantError = (
    operation: string,
  ): ZeroError<"REENTRANT_OPERATION"> =>
    new ZeroError(
      "REENTRANT_OPERATION",
      `Cannot call ${operation} inside a host observer callback.`,
      { details: { operation, phase: currentPhase } },
    );

  const assertNotObserver = (operation: string): void => {
    if (observerDepth > 0) {
      throw observerReentrantError(operation);
    }
  };

  const assertRunning = (operation: string): void => {
    if (currentPhase !== "running") {
      throw new ZeroError(
        "INVALID_PHASE",
        `Cannot call ${operation} while host phase is "${currentPhase}".`,
        { details: { operation, phase: currentPhase } },
      );
    }
  };

  const transitionTo = (next: HostPhase): void => {
    const prev = currentPhase;
    currentPhase = next;
    options?.onPhaseChange?.(prev, next);
  };

  return {
    phase(): HostPhase {
      return currentPhase;
    },

    runObserver(fn: () => void): void {
      observerDepth += 1;
      try {
        fn();
      } finally {
        observerDepth -= 1;
      }
    },

    async runBoot(handlers: BootHandlers): Promise<void> {
      if (observerDepth > 0) {
        throw observerReentrantError("boot()");
      }
      if (currentPhase !== "created") {
        throw new ZeroError(
          "INVALID_PHASE",
          `Cannot call boot() while host phase is "${currentPhase}".`,
          { details: { operation: "boot()", phase: currentPhase } },
        );
      }

      let bootError: unknown;
      let failed = false;
      try {
        transitionTo("booting");
        await handlers.execute();
      } catch (error) {
        failed = true;
        bootError = error;
      }

      if (failed) {
        transitionTo("stopped");
        handlers.onFailure?.(bootError);
        throw bootError;
      }

      transitionTo("running");
      handlers.onSuccess?.();
    },

    runSyncMutation<T>(operation: string, fn: () => T): T {
      assertNotObserver(operation);
      assertRunning(operation);
      if (syncBusy) {
        throw new ZeroError(
          "REENTRANT_OPERATION",
          `Cannot call ${operation} re-entrantly during a synchronous plugin callback.`,
          { details: { operation, phase: currentPhase } },
        );
      }
      // Acquire the guard before touching user-supplied descriptors or arrays so hostile getters
      // during preflight validation cannot mutate or shut down the host.
      syncBusy = true;
      try {
        return fn();
      } finally {
        syncBusy = false;
      }
    },

    runSyncRead<T>(operation: string, fn: () => T): T {
      assertNotObserver(operation);
      assertRunning(operation);
      const prevBusy = syncBusy;
      syncBusy = true;
      try {
        return fn();
      } finally {
        syncBusy = prevBusy;
      }
    },

    runShutdown(handlers: ShutdownHandlers): Promise<void> {
      if (observerDepth > 0) {
        return Promise.reject(observerReentrantError("shutdown()"));
      }
      if (currentPhase === "stopped") {
        return Promise.resolve();
      }
      if (currentPhase === "created") {
        try {
          transitionTo("stopped");
          handlers.onCreated?.();
        } catch (error) {
          return Promise.reject(error);
        }
        return Promise.resolve();
      }
      if (currentPhase === "booting") {
        return Promise.reject(
          new ZeroError(
            "INVALID_PHASE",
            'Cannot call shutdown() while host phase is "booting".',
            { details: { operation: "shutdown()", phase: "booting" } },
          ),
        );
      }
      if (currentPhase === "shutting_down") {
        return inFlightShutdown!;
      }
      if (syncBusy) {
        return Promise.reject(
          new ZeroError(
            "REENTRANT_OPERATION",
            "Cannot call shutdown() re-entrantly during a synchronous plugin callback.",
            { details: { operation: "shutdown()", phase: "running" } },
          ),
        );
      }

      const {
        promise: shutdownPromise,
        resolve: resolveShutdown,
        reject: rejectShutdown,
      } = Promise.withResolvers<void>();
      // Establish `inFlightShutdown` before running any observers or cleanup hooks so synchronous
      // plugin teardown calls observe the same in-flight Promise.
      inFlightShutdown = shutdownPromise;

      void (async () => {
        let teardownError: unknown;
        let failed = false;
        try {
          transitionTo("shutting_down");
          await handlers.teardown();
        } catch (error) {
          failed = true;
          teardownError = error;
        }
        inFlightShutdown = null;
        try {
          transitionTo("stopped");
        } catch (error) {
          if (!failed) {
            failed = true;
            teardownError = error;
          }
        }
        try {
          handlers.onStopped?.();
        } catch (error) {
          if (!failed) {
            failed = true;
            teardownError = error;
          }
        }
        if (failed) {
          rejectShutdown(teardownError);
        } else {
          resolveShutdown();
        }
      })();

      return shutdownPromise;
    },
  };
}
