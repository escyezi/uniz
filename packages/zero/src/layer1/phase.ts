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

/**
 * Monotonic 7-state phase controller and synchronous plugin/observer re-entrancy guard
 * governing all public operations on a Layer 1 `Host`.
 */
export interface HostPhaseController {
  /** Returns the current monotonic lifecycle phase. */
  phase(): HostPhase;

  /**
   * Validates the monotonic transition table, updates the current phase,
   * and synchronously invokes `onPhaseChange(from, to)`.
   *
   * @throws {ZeroError} With `INVALID_PHASE` when transitioning from the current phase to `next` is illegal.
   */
  transitionTo(next: HostPhase): void;

  /**
   * Executes a host observer callback (`onEvent` / `onEventError`) under the observer guard,
   * blocking `boot`, `start`, `mount`, `mountAll`, `unmount`, `use`, `tryUse`, and `shutdown`
   * with `REENTRANT_OPERATION` while allowing pure inspection methods (`phase`, `mountedPlugins`, `inspect`).
   */
  runObserver(fn: () => void): void;

  /**
   * Enforces canonical preflight guard priority for async lifecycle operations (`boot`, `start`, `shutdown`):
   * observer re-entrancy (`REENTRANT_OPERATION`) -> phase legality (`INVALID_PHASE`) -> sync callback
   * re-entrancy (`REENTRANT_OPERATION`), then optionally executes a zero-side-effect validator under `syncBusy`.
   *
   * @throws {ZeroError} With `REENTRANT_OPERATION` or `INVALID_PHASE`, or any error thrown by `validate`.
   */
  runPreflight<T = void>(
    operation: string,
    isAllowedPhase: (phase: HostPhase) => boolean,
    validate?: () => T,
  ): T;

  /**
   * Guards a synchronous mutating host operation (`mount`, `mountAll`, `unmount`) in `"booted"` or `"running"`,
   * rejecting observer re-entrancy (`REENTRANT_OPERATION`), invalid phases (`INVALID_PHASE`),
   * and nested sync plugin re-entrancy (`REENTRANT_OPERATION`).
   *
   * @throws {ZeroError} With `REENTRANT_OPERATION` or `INVALID_PHASE`, or any error thrown by `fn`.
   */
  runSyncMutation<T>(operation: string, fn: () => T): T;

  /**
   * Guards a synchronous service read operation (`use`, `tryUse`) in `"booted"`, `"starting"`, or `"running"`,
   * rejecting observer callbacks (`REENTRANT_OPERATION`) while allowing nested reads
   * during sync plugin callbacks and blocking mutating, start, boot, or shutdown re-entrancy triggered by
   * hostile descriptor getters.
   *
   * @throws {ZeroError} With `REENTRANT_OPERATION` or `INVALID_PHASE`, or any error thrown by `fn`.
   */
  runSyncRead<T>(operation: string, fn: () => T): T;
}

const ALLOWED_TRANSITIONS: Readonly<Record<HostPhase, readonly HostPhase[]>> = {
  created: ["booting", "stopped"],
  booting: ["booted", "stopped"],
  booted: ["starting", "shutting_down"],
  starting: ["running", "shutting_down"],
  running: ["shutting_down"],
  shutting_down: ["stopped"],
  stopped: [],
};

const isSyncMutationPhase = (phase: HostPhase): boolean =>
  phase === "booted" || phase === "running";

/** Creates an isolated `HostPhaseController` starting in `"created"`. */
export function createHostPhaseController(
  options?: HostPhaseControllerOptions,
): HostPhaseController {
  let currentPhase: HostPhase = "created";
  let syncBusy = false;
  let observerDepth = 0;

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

  const assertCanEnter = (
    operation: string,
    isAllowedPhase: (phase: HostPhase) => boolean,
  ): void => {
    assertNotObserver(operation);
    if (!isAllowedPhase(currentPhase)) {
      throw new ZeroError(
        "INVALID_PHASE",
        `Cannot call ${operation} while host phase is "${currentPhase}".`,
        { details: { operation, phase: currentPhase } },
      );
    }
    if (syncBusy) {
      throw syncReentrantError(operation);
    }
  };

  return {
    phase(): HostPhase {
      return currentPhase;
    },

    transitionTo(next: HostPhase): void {
      if (!ALLOWED_TRANSITIONS[currentPhase].includes(next)) {
        throw new ZeroError(
          "INVALID_PHASE",
          `Cannot transition host phase: "${currentPhase}" -> "${next}" is not allowed.`,
          {
            details: {
              operation: `transitionTo("${next}")`,
              phase: currentPhase,
            },
          },
        );
      }
      const prev = currentPhase;
      currentPhase = next;
      options?.onPhaseChange?.(prev, next);
    },

    runObserver(fn: () => void): void {
      observerDepth += 1;
      try {
        fn();
      } finally {
        observerDepth -= 1;
      }
    },

    runPreflight<T = void>(
      operation: string,
      isAllowedPhase: (phase: HostPhase) => boolean,
      validate?: () => T,
    ): T {
      assertCanEnter(operation, isAllowedPhase);
      if (!validate) {
        return undefined as T;
      }
      syncBusy = true;
      try {
        return validate();
      } finally {
        syncBusy = false;
      }
    },

    runSyncMutation<T>(operation: string, fn: () => T): T {
      assertCanEnter(operation, isSyncMutationPhase);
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
  };
}
