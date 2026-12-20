import { ZeroError } from "./errors.ts";

/** Monotonic lifecycle phase of a `@escyezi/zero` Layer 1 `Host`. */
export type HostPhase =
  | "created"
  | "booting"
  | "booted"
  | "starting"
  | "running"
  | "shutting_down"
  | "stopped";

/** Optional hooks supplied to `createHostPhaseController()`. */
export interface HostPhaseControllerOptions {
  /** Invoked synchronously immediately after every monotonic phase transition. */
  readonly onPhaseChange?: (from: HostPhase, to: HostPhase) => void;
}

/** Callbacks supplied to `HostPhaseController.runBoot()`. */
export interface BootHandlers {
  /** Executes static boot while the phase is `"booting"`. */
  readonly execute: () => Promise<void>;
  /** Invoked synchronously right after transitioning `"booting" -> "booted"`. */
  readonly onSuccess?: () => void;
  /** Invoked synchronously right after transitioning `"booting" -> "stopped"` on failure. */
  readonly onFailure?: (error: unknown) => void;
}

/** Interruption controls exposed to `StartHandlers.execute()`. */
export interface StartExecutionControls {
  /** Registers the abort callback invoked synchronously outside observer guards if `shutdown()` interrupts `"starting"`. */
  readonly setInterrupt: (fn: (() => void) | null) => void;
  /** Reports whether `host.shutdown()` has preempted this `start()` run. */
  readonly isShutdownInterrupted: () => boolean;
}

/** Outcome returned by `StartHandlers.execute()`. */
export type StartExecutionResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly primaryError: unknown };

/** Outcome returned by `StartHandlers.rollback()`. */
export interface StartRollbackResult {
  /** Final error rejecting `start()` (original primary error on clean rollback, or `ROLLBACK_FAILED`). */
  readonly startError: unknown;
  /** Whether rollback cleanup encountered failures that should reject any concurrent `shutdown()`. */
  readonly hasShutdownError: boolean;
  /** Error rejecting any concurrent `shutdown()` joined during rollback (e.g. `DISPOSE_FAILED`). */
  readonly shutdownError?: unknown;
}

/** Callbacks supplied to `HostPhaseController.runStart()`. */
export interface StartHandlers<TValidatedOptions = void> {
  /**
   * Zero-side-effect preflight options validator executed under the `syncBusy` guard
   * before transitioning `"booted" -> "starting"`.
   */
  readonly validateOptions?: () => TValidatedOptions;

  /** Executes startup hooks while the phase is `"starting"`. */
  readonly execute: (
    options: TValidatedOptions,
    controls: StartExecutionControls,
  ) => Promise<StartExecutionResult>;

  /**
   * Optional synchronous finalizer invoked immediately after `execute()` settles, in the exact
   * same synchronous turn as checking `shutdownInterrupted` and transitioning `"starting" -> "running"`.
   * When `canCommit` is `true`, may perform a final cancellation check and return `{ ok: false, primaryError }`
   * to divert to rollback instead of entering `"running"`. Always invoked so external signal bridges
   * are released before teardown, `"running"`, or rollback.
   */
  readonly finalizeExecute?: (
    canCommit: boolean,
  ) => StartExecutionResult | undefined;

  /** Invoked synchronously right after transitioning `"starting" -> "running"`. */
  readonly onSuccess?: () => void;

  /**
   * Runs 3-stage rollback cleanup after transitioning `"starting" -> "shutting_down"`
   * when `start()` failed or was aborted by its own signal without `shutdown()` preemption.
   */
  readonly rollback: (primaryError: unknown) => Promise<StartRollbackResult>;

  /** Invoked synchronously right after transitioning `"shutting_down" -> "stopped"` after rollback. */
  readonly onRollbackStopped?: (finalStartError: unknown) => void;

  /** Resolves the `START_ABORTED` error rejecting `start()` when preempted by `shutdown()`. */
  readonly resolveShutdownAbortError: () => unknown;

  /**
   * Invoked synchronously right after transitioning `"shutting_down" -> "stopped"` when
   * `"starting"` was interrupted by `shutdown()`, strictly before `ShutdownHandlers.onStopped`.
   */
  readonly onShutdownInterruptedStopped?: (startAbortError: unknown) => void;
}

/** Callbacks supplied to `HostPhaseController.runShutdown()`. */
export interface ShutdownHandlers<TValidatedOptions = void> {
  /**
   * Zero-side-effect preflight options validator executed under the `syncBusy` guard
   * in all non-rejected phases (`created`, `booted`, `starting`, `running`, `shutting_down`, `stopped`).
   */
  readonly validateOptions?: () => TValidatedOptions;

  /** Runs synchronously after transitioning `"created" -> "stopped"` before boot. */
  readonly onCreated?: () => void;

  /**
   * Runs teardown when shutting down from `"booted"`, `"starting"` (after the in-flight start hook settles),
   * or `"running"`.
   */
  readonly teardown: (
    fromPhase: "booted" | "starting" | "running",
    options: TValidatedOptions,
  ) => Promise<void>;

  /** Runs synchronously right after transitioning `"shutting_down" -> "stopped"` and clearing in-flight state. */
  readonly onStopped?: () => void;
}

/**
 * Single-control-flow handoff state shared between `runStart()` and `runShutdown()` while
 * phase is `"starting"`. `runShutdown()` only validates options, transitions to `"shutting_down"`,
 * deposits its teardown/onStopped callbacks here, and triggers `interrupt()` synchronously;
 * `runStart()` awaits the in-flight `onStart` hook, runs the deposited teardown on its own
 * async chain, and settles both Promises after transitioning to `"stopped"`.
 */
interface ActiveStartSession {
  interrupt: (() => void) | null;
  shutdownInterrupted: boolean;
  shutdownTeardown: (() => Promise<void>) | null;
  shutdownOnStopped: (() => void) | null;
}

/**
 * Monotonic phase state machine, synchronous plugin/observer re-entrancy guards,
 * `start()` / `shutdown()` interruption coordinator, and in-flight shutdown deduplicator
 * governing all public operations on a Layer 1 `Host`.
 */
export interface HostPhaseController {
  /** Returns the current monotonic lifecycle phase. */
  phase(): HostPhase;

  /**
   * Executes a host observer callback (`onEvent` / `onEventError`) under the observer guard,
   * blocking `boot`, `start`, `mount`, `mountAll`, `unmount`, `use`, `tryUse`, and `shutdown`
   * with `REENTRANT_OPERATION` while allowing pure inspection methods (`phase`, `mountedPlugins`, `inspect`).
   */
  runObserver(fn: () => void): void;

  /**
   * Transitions `"created" -> "booting"`, awaits `execute`, and settles to `"booted"` on success
   * or `"stopped"` on failure. Always returns a Promise and never throws synchronously.
   */
  runBoot(handlers: BootHandlers): Promise<void>;

  /**
   * Validates options with zero side effects under `syncBusy`, transitions `"booted" -> "starting"`,
   * awaits `execute`, and settles to `"running"` on success or coordinates rollback / `shutdown()`
   * interruption through `"shutting_down" -> "stopped"`. Always returns a Promise and never throws synchronously.
   */
  runStart<TValidatedOptions = void>(
    handlers: StartHandlers<TValidatedOptions>,
  ): Promise<void>;

  /**
   * Guards a synchronous mutating host operation (`mount`, `mountAll`, `unmount`) in `"booted"` or `"running"`,
   * rejecting observer re-entrancy (`REENTRANT_OPERATION`), invalid phases (`INVALID_PHASE`),
   * and nested sync plugin re-entrancy (`REENTRANT_OPERATION`).
   */
  runSyncMutation<T>(operation: string, fn: () => T): T;

  /**
   * Guards a synchronous service read operation (`use`, `tryUse`) in `"booted"`, `"starting"`, or `"running"`,
   * rejecting observer callbacks (`REENTRANT_OPERATION`) while allowing nested reads
   * during sync plugin callbacks and blocking mutating, start, boot, or shutdown re-entrancy triggered by
   * hostile descriptor getters.
   */
  runSyncRead<T>(operation: string, fn: () => T): T;

  /**
   * Orchestrates preflight option validation, phase transitions, `starting` interruption,
   * and Promise deduplication for `shutdown()`. Always returns a Promise and never throws synchronously.
   */
  runShutdown<TValidatedOptions = void>(
    handlers: ShutdownHandlers<TValidatedOptions>,
  ): Promise<void>;
}

/** Creates an isolated `HostPhaseController` starting in `"created"`. */
export function createHostPhaseController(
  options?: HostPhaseControllerOptions,
): HostPhaseController {
  let currentPhase: HostPhase = "created";
  let syncBusy = false;
  let observerDepth = 0;

  let inFlightShutdown: Promise<void> | null = null;
  let resolveInFlightShutdown: (() => void) | null = null;
  let rejectInFlightShutdown: ((error: unknown) => void) | null = null;
  let activeStart: ActiveStartSession | null = null;

  const observerReentrantError = (
    operation: string,
  ): ZeroError<"REENTRANT_OPERATION"> =>
    new ZeroError(
      "REENTRANT_OPERATION",
      `Cannot call ${operation} inside a host observer callback.`,
      { details: { operation, phase: currentPhase } },
    );

  const syncReentrantError = (
    operation: string,
  ): ZeroError<"REENTRANT_OPERATION"> =>
    new ZeroError(
      "REENTRANT_OPERATION",
      `Cannot call ${operation} re-entrantly during a synchronous plugin callback.`,
      { details: { operation, phase: currentPhase } },
    );

  const assertNotObserver = (operation: string): void => {
    if (observerDepth > 0) {
      throw observerReentrantError(operation);
    }
  };

  const transitionTo = (next: HostPhase): void => {
    const prev = currentPhase;
    currentPhase = next;
    options?.onPhaseChange?.(prev, next);
  };

  const takeInFlightShutdown = (): {
    readonly resolve: (() => void) | null;
    readonly reject: ((error: unknown) => void) | null;
  } => {
    const resolve = resolveInFlightShutdown;
    const reject = rejectInFlightShutdown;
    inFlightShutdown = null;
    resolveInFlightShutdown = null;
    rejectInFlightShutdown = null;
    return { resolve, reject };
  };

  const finalizeStopped = (
    initialFailed: boolean,
    initialError: unknown,
    callbacks: readonly ((() => void) | undefined)[],
  ): { readonly failed: boolean; readonly error: unknown } => {
    let failed = initialFailed;
    let error = initialError;
    try {
      transitionTo("stopped");
    } catch (e) {
      if (!failed) {
        failed = true;
        error = e;
      }
    }
    for (const cb of callbacks) {
      try {
        cb?.();
      } catch (e) {
        if (!failed) {
          failed = true;
          error = e;
        }
      }
    }
    return { failed, error };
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
      if (syncBusy) {
        throw syncReentrantError("boot()");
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

      transitionTo("booted");
      handlers.onSuccess?.();
    },

    async runStart<TValidatedOptions = void>(
      handlers: StartHandlers<TValidatedOptions>,
    ): Promise<void> {
      if (observerDepth > 0) {
        throw observerReentrantError("start()");
      }
      if (currentPhase !== "booted") {
        throw new ZeroError(
          "INVALID_PHASE",
          `Cannot call start() while host phase is "${currentPhase}".`,
          { details: { operation: "start()", phase: currentPhase } },
        );
      }
      if (syncBusy) {
        throw syncReentrantError("start()");
      }

      let validatedOptions!: TValidatedOptions;
      if (handlers.validateOptions) {
        syncBusy = true;
        try {
          validatedOptions = handlers.validateOptions();
        } finally {
          syncBusy = false;
        }
      }

      const session: ActiveStartSession = {
        interrupt: null,
        shutdownInterrupted: false,
        shutdownTeardown: null,
        shutdownOnStopped: null,
      };
      activeStart = session;

      const controls: StartExecutionControls = {
        setInterrupt(fn: (() => void) | null): void {
          session.interrupt = fn;
        },
        isShutdownInterrupted(): boolean {
          return session.shutdownInterrupted;
        },
      };

      let execResult: StartExecutionResult = { ok: true };
      let execThrew = false;
      let execThrowError: unknown;

      try {
        transitionTo("starting");
        if (!session.shutdownInterrupted) {
          execResult = await handlers.execute(validatedOptions, controls);
        }
      } catch (error) {
        execThrew = true;
        execThrowError = error;
      } finally {
        session.interrupt = null;
      }

      const canCommit =
        !session.shutdownInterrupted && !execThrew && execResult.ok;
      if (handlers.finalizeExecute) {
        try {
          const finalResult = handlers.finalizeExecute(canCommit);
          if (canCommit && finalResult !== undefined && !finalResult.ok) {
            execResult = finalResult;
          }
        } catch (error) {
          if (canCommit) {
            execThrew = true;
            execThrowError = error;
          }
        }
      }

      // Path A: preempted by host.shutdown() during "starting" (single control flow).
      if (session.shutdownInterrupted) {
        const teardown = session.shutdownTeardown;
        const shutdownOnStopped = session.shutdownOnStopped;
        session.shutdownTeardown = null;
        session.shutdownOnStopped = null;
        activeStart = null;

        const startAbortError = handlers.resolveShutdownAbortError();

        let teardownFailed = false;
        let teardownError: unknown;
        try {
          if (teardown) {
            await teardown();
          }
        } catch (error) {
          teardownFailed = true;
          teardownError = error;
        }

        const { resolve, reject } = takeInFlightShutdown();
        const final = finalizeStopped(teardownFailed, teardownError, [
          handlers.onShutdownInterruptedStopped
            ? () => handlers.onShutdownInterruptedStopped!(startAbortError)
            : undefined,
          shutdownOnStopped ?? undefined,
        ]);

        if (final.failed) {
          reject?.(final.error);
        } else {
          resolve?.();
        }
        throw startAbortError;
      }

      activeStart = null;

      // Path B: startup succeeded cleanly.
      if (!execThrew && execResult.ok) {
        transitionTo("running");
        handlers.onSuccess?.();
        return;
      }

      // Path C: startup failed or was aborted by options.signal without shutdown() preemption.
      const primaryError = execThrew
        ? execThrowError
        : (execResult as { readonly ok: false; readonly primaryError: unknown })
            .primaryError;

      let finalStartError: unknown = primaryError;
      let hasShutdownError = false;
      let shutdownError: unknown;

      try {
        transitionTo("shutting_down");
        const rollbackOutcome = await handlers.rollback(primaryError);
        finalStartError = rollbackOutcome.startError;
        hasShutdownError = rollbackOutcome.hasShutdownError;
        shutdownError = rollbackOutcome.shutdownError;
      } catch (error) {
        finalStartError = error;
        hasShutdownError = true;
        shutdownError = error;
      }

      const { resolve, reject } = takeInFlightShutdown();
      const final = finalizeStopped(hasShutdownError, shutdownError, [
        handlers.onRollbackStopped
          ? () => handlers.onRollbackStopped!(finalStartError)
          : undefined,
      ]);

      if (resolve !== null) {
        if (final.failed) {
          reject?.(final.error);
        } else {
          resolve();
        }
      }

      throw finalStartError;
    },

    runSyncMutation<T>(operation: string, fn: () => T): T {
      assertNotObserver(operation);
      if (currentPhase !== "booted" && currentPhase !== "running") {
        throw new ZeroError(
          "INVALID_PHASE",
          `Cannot call ${operation} while host phase is "${currentPhase}".`,
          { details: { operation, phase: currentPhase } },
        );
      }
      if (syncBusy) {
        throw syncReentrantError(operation);
      }
      // Acquire the guard before touching user-supplied descriptors or arrays so hostile getters
      // during preflight validation cannot mutate, start, or shut down the host.
      syncBusy = true;
      try {
        return fn();
      } finally {
        syncBusy = false;
      }
    },

    runSyncRead<T>(operation: string, fn: () => T): T {
      assertNotObserver(operation);
      if (
        currentPhase !== "booted" &&
        currentPhase !== "starting" &&
        currentPhase !== "running"
      ) {
        throw new ZeroError(
          "INVALID_PHASE",
          `Cannot call ${operation} while host phase is "${currentPhase}".`,
          { details: { operation, phase: currentPhase } },
        );
      }
      const prevBusy = syncBusy;
      syncBusy = true;
      try {
        return fn();
      } finally {
        syncBusy = prevBusy;
      }
    },

    runShutdown<TValidatedOptions = void>(
      handlers: ShutdownHandlers<TValidatedOptions>,
    ): Promise<void> {
      if (observerDepth > 0) {
        return Promise.reject(observerReentrantError("shutdown()"));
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
      if (syncBusy) {
        return Promise.reject(syncReentrantError("shutdown()"));
      }

      let validatedOptions!: TValidatedOptions;
      if (handlers.validateOptions) {
        syncBusy = true;
        try {
          validatedOptions = handlers.validateOptions();
        } catch (error) {
          return Promise.reject(error);
        } finally {
          syncBusy = false;
        }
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
      if (currentPhase === "shutting_down") {
        if (!inFlightShutdown) {
          // Lazily materialize a shared shutdown Promise only when a caller joins start() rollback,
          // avoiding unhandled rejections on dirty rollback when nobody called shutdown().
          const deferred = Promise.withResolvers<void>();
          inFlightShutdown = deferred.promise;
          resolveInFlightShutdown = deferred.resolve;
          rejectInFlightShutdown = deferred.reject;
        }
        return inFlightShutdown;
      }

      const fromPhase = currentPhase;
      const {
        promise: shutdownPromise,
        resolve: resolveShutdown,
        reject: rejectShutdown,
      } = Promise.withResolvers<void>();
      // Establish `inFlightShutdown` before running observers or hooks so concurrent or nested
      // shutdown calls observe the same in-flight Promise.
      inFlightShutdown = shutdownPromise;

      if (fromPhase === "starting") {
        const session = activeStart!;
        resolveInFlightShutdown = resolveShutdown;
        rejectInFlightShutdown = rejectShutdown;
        session.shutdownInterrupted = true;
        session.shutdownTeardown = () =>
          handlers.teardown("starting", validatedOptions);
        session.shutdownOnStopped = handlers.onStopped ?? null;

        try {
          transitionTo("shutting_down");
        } catch (error) {
          session.shutdownTeardown = () => Promise.reject(error);
        }

        // Fire abort strictly outside the observer guard so abort listeners are never treated as observers.
        const interrupt = session.interrupt;
        session.interrupt = null;
        try {
          interrupt?.();
        } catch {
          // Never throw synchronously from shutdown(); runStart completes teardown cleanly.
        }
        return shutdownPromise;
      }

      void (async () => {
        let teardownError: unknown;
        let failed = false;
        try {
          transitionTo("shutting_down");
          await handlers.teardown(fromPhase, validatedOptions);
        } catch (error) {
          failed = true;
          teardownError = error;
        }
        inFlightShutdown = null;
        const final = finalizeStopped(failed, teardownError, [
          handlers.onStopped,
        ]);
        if (final.failed) {
          rejectShutdown(final.error);
        } else {
          resolveShutdown();
        }
      })();

      return shutdownPromise;
    },
  };
}
