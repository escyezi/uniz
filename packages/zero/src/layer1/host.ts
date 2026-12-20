import type {
  DynamicPluginDefinition,
  ServiceDefinition,
  StaticPluginDefinition,
} from "../layer0/index.ts";
import {
  createDynamicRuntime,
  type DynamicRuntime,
} from "./dynamic_runtime.ts";
import {
  createDisposeError,
  type DisposeFailure,
  wrapRollbackError,
} from "./errors.ts";
import {
  createHostEventEmitter,
  type HostEventEmitter,
  type HostOptions,
  type HostSnapshot,
  validateHostOptions,
} from "./observer.ts";
import { createHostPhaseController, type HostPhase } from "./phase.ts";
import { createServiceRegistry } from "./registry.ts";
import {
  createStartCancellation,
  type StartCancellation,
} from "./start_cancellation.ts";
import {
  createStaticRuntime,
  type StaticStartOutcome,
} from "./static_runtime.ts";
import { validateSignalOptions } from "./validate.ts";

export type {
  BootDepSnapshot,
  BootOptDepSnapshot,
  BootUnitDescriptor,
  DynamicPluginSnapshot,
  HostEvent,
  HostOptions,
  HostSnapshot,
  ServiceSnapshot,
  StaticUnitIdentity,
} from "./observer.ts";
export type { HostPhase } from "./phase.ts";

/** Optional configuration passed to `host.start(options?)`. */
export interface HostStartOptions {
  /** Optional cancellation/timeout signal merged into the `AbortSignal` passed to `onStart(signal)`. */
  readonly signal?: AbortSignal;
}

/** Optional configuration passed to `host.shutdown(options?)`. */
export interface HostShutdownOptions {
  /** Optional cancellation/timeout signal passed to `onStop(signal)`. */
  readonly signal?: AbortSignal;
}

/**
 * In-memory runtime host for `@escyezi/zero` static and dynamic plugins.
 * Orchestrates static boot (validate -> plan -> sequential async execute -> freeze bindings),
 * synchronous dynamic hot-swapping (`mount` / `mountAll` / `unmount`), optional static runtime
 * activation (`start`), three-stage reverse `shutdown` (`onStop` -> dynamic unmount -> static `onDispose`),
 * and pure-data lifecycle inspection (`inspect`).
 */
export interface Host {
  /** Returns the current monotonic lifecycle phase. */
  phase(): HostPhase;

  /**
   * Returns a deeply frozen, JSON-serializable snapshot of committed host state:
   * phase, active static plugins, frozen static services, and currently mounted dynamic plugins.
   * `boot()` is atomic with respect to `inspect()`: `staticPlugins` and `services` stay empty
   * until static boot succeeds and freezes the service binding table.
   * Never exposes `ServiceDefinition` object references or service instances, and is safe to call
   * in all phases (including inside `onEvent` / `onEventError` observer callbacks).
   */
  inspect(): HostSnapshot;

  /**
   * Boots static plugins in deterministic topological order, freezes the service binding table,
   * and transitions to `"booted"`.
   * Rolls back any started units in reverse topological order (LIFO hooks per unit) and transitions
   * to `"stopped"` on any failure.
   *
   * @throws {ZeroError} When called outside `"created"`, inside an observer or busy callback, or when validation, planning, execution, or rollback fails.
   */
  boot(staticPlugins: readonly StaticPluginDefinition[]): Promise<void>;

  /**
   * Executes static `onStart` hooks in deterministic topological + unit FIFO order after static
   * `boot()` and initial dynamic `mountAll()`, transitioning `"booted" -> "starting" -> "running"`.
   * On hook failure or external `options.signal` abort, rolls back via 3-stage cleanup
   * (`onStop` -> dynamic unmount -> static `onDispose`) and transitions to `"stopped"`.
   * If interrupted by `host.shutdown()`, settles with `ZeroError("START_ABORTED")` after 3-stage shutdown completes.
   *
   * @throws {ZeroError} When called outside `"booted"`, re-entered synchronously or from an observer callback, when `options` is invalid, or when startup is aborted or fails/rolls back.
   */
  start(options?: HostStartOptions): Promise<void>;

  /**
   * Synchronously mounts a single dynamic plugin against the frozen service binding table.
   * Rolls back the plugin's registered `onDispose` hooks in LIFO order on failure.
   *
   * @throws {ZeroError} When called outside `"booted"` or `"running"`, re-entered synchronously or from an observer callback, or when validation/mount/rollback fails.
   */
  mount(plugin: DynamicPluginDefinition): void;

  /**
   * Atomically mounts a batch of dynamic plugins synchronously.
   * Pre-validates the entire batch with zero side effects before mounting in order;
   * if any plugin fails, rolls back that plugin and reverse-unmounts all earlier plugins in the batch.
   *
   * @throws {ZeroError} When called outside `"booted"` or `"running"`, re-entered synchronously or from an observer callback, or when validation/mount/rollback fails.
   */
  mountAll(plugins: readonly DynamicPluginDefinition[]): void;

  /**
   * Synchronously unmounts a dynamic plugin addressed by object reference.
   * Returns `true` when the plugin was mounted and unmounted, or `false` when not currently mounted.
   *
   * @throws {ZeroError} When called outside `"booted"` or `"running"`, re-entered synchronously or from an observer callback, `plugin` is invalid, or cleanup fails.
   */
  unmount(plugin: DynamicPluginDefinition): boolean;

  /**
   * Reads a static service instance from the frozen binding table by `ServiceDefinition` object reference.
   *
   * @throws {ZeroError} When called outside `"booted"`, `"starting"`, or `"running"`, inside an observer callback, `service` is invalid, or no provider exists.
   */
  use<T>(service: ServiceDefinition<T>): T;

  /**
   * Reads a static service instance from the frozen binding table by `ServiceDefinition` object reference,
   * or returns `undefined` if no provider exists.
   *
   * @throws {ZeroError} When called outside `"booted"`, `"starting"`, or `"running"`, inside an observer callback, or `service` is invalid.
   */
  tryUse<T>(service: ServiceDefinition<T>): T | undefined;

  /** Returns a frozen snapshot of currently mounted dynamic plugins in mount order. */
  mountedPlugins(): readonly DynamicPluginDefinition[];

  /**
   * Performs reverse shutdown:
   * - `"created"`: validates `options`, transitions synchronously to `"stopped"`, and resolves;
   * - `"booted"`: skips `onStop` and executes 2-stage teardown (dynamic unmount -> static `onDispose`);
   * - `"starting"`: aborts in-flight startup, waits for the active `onStart` hook to settle, and executes 3-stage teardown;
   * - `"running"`: executes 3-stage teardown (`onStop` -> dynamic unmount -> static `onDispose`);
   * - `"shutting_down"`: validates `options` and shares the in-flight shutdown Promise;
   * - `"stopped"`: validates `options` and resolves idempotently.
   *
   * @throws {ZeroError} When called during `"booting"`, re-entered synchronously or from an observer callback, when `options` is invalid, or when any stop/cleanup hook fails (`DISPOSE_FAILED`).
   */
  shutdown(options?: HostShutdownOptions): Promise<void>;
}

interface ActiveStartSession {
  readonly cancellation: StartCancellation;
  shutdownStopSignal: AbortSignal | undefined;
}

type ShutdownSettlement =
  | {
      readonly deferred: PromiseWithResolvers<void>;
      readonly ok: true;
    }
  | {
      readonly deferred: PromiseWithResolvers<void>;
      readonly ok: false;
      readonly error: unknown;
    };

const EMPTY_SNAPSHOT_LIST: readonly never[] = Object.freeze([]);

/**
 * Creates an isolated `@escyezi/zero` Layer 1 in-memory runtime `Host`.
 *
 * @throws {ZeroError} With `INVALID_ARGUMENT` when `options` or its callbacks are invalid.
 */
export function createHost(options?: HostOptions): Host {
  const validatedOptions = validateHostOptions(options);
  let emit: HostEventEmitter | undefined;
  const phase = createHostPhaseController(
    validatedOptions.onEvent
      ? {
          onPhaseChange: (from, to) => {
            emit?.({ type: "phase:change", from, to });
          },
        }
      : undefined,
  );
  emit = createHostEventEmitter(validatedOptions, (fn) => {
    phase.runObserver(fn);
  });
  const registry = createServiceRegistry();
  const staticRuntime = createStaticRuntime(registry, emit);
  // Keep this callback in `createHost` scope so `dynamicRuntime` never retains `boot(staticPlugins)` arguments.
  const isReservedStaticPluginId = (id: string): boolean =>
    staticRuntime.hasPluginId(id);

  let dynamicRuntime: DynamicRuntime | null = null;
  let inFlightShutdown: PromiseWithResolvers<void> | null = null;
  let activeStart: ActiveStartSession | null = null;

  const ensureInFlightShutdown = (): PromiseWithResolvers<void> => {
    inFlightShutdown ??= Promise.withResolvers<void>();
    return inFlightShutdown;
  };

  const prepareShutdownSettlement = (
    failures: readonly DisposeFailure[],
    unexpectedError?: { readonly value: unknown },
  ): ShutdownSettlement | null => {
    // Resolve the rejection payload while still in `"shutting_down"` with `inFlightShutdown`
    // intact, so hostile error `message` getters see the active Promise and end-event observers
    // cannot mutate the formatted `DISPOSE_FAILED` summary.
    const deferred = inFlightShutdown;
    if (deferred === null) {
      return null;
    }
    try {
      if (unexpectedError !== undefined) {
        return { deferred, ok: false, error: unexpectedError.value };
      }
      if (failures.length > 0) {
        return {
          deferred,
          ok: false,
          error: createDisposeError("shutdown()", failures),
        };
      }
      return { deferred, ok: true };
    } finally {
      inFlightShutdown = null;
    }
  };

  const settleShutdown = (settlement: ShutdownSettlement | null): void => {
    if (settlement === null) {
      return;
    }
    if (settlement.ok) {
      settlement.deferred.resolve();
    } else {
      settlement.deferred.reject(settlement.error);
    }
  };

  const runTeardown = async (
    includeStop: boolean,
    reason: "rollback" | "shutdown",
    stopSignal: AbortSignal | undefined,
  ): Promise<readonly DisposeFailure[]> => {
    const currentDynamic = dynamicRuntime!;
    let stopFailures: readonly DisposeFailure[] = [];
    let dynamicFailures: readonly DisposeFailure[] = [];
    let staticFailures: readonly DisposeFailure[] = [];

    try {
      if (includeStop && staticRuntime.phase() === "running") {
        // Create a fresh per-teardown AbortSignal when omitted so hooks cannot retain shared globals.
        const effectiveSignal = stopSignal ?? new AbortController().signal;
        stopFailures = await staticRuntime.stop(effectiveSignal, reason);
      }
    } finally {
      try {
        dynamicFailures = currentDynamic.dispose(reason);
      } finally {
        dynamicRuntime = null;
        staticFailures = await staticRuntime.dispose(reason);
      }
    }

    return [...stopFailures, ...dynamicFailures, ...staticFailures];
  };

  const executeShutdownTeardown = async (
    fromPhase: "booted" | "starting" | "running",
    stopSignal: AbortSignal | undefined,
  ): Promise<readonly DisposeFailure[]> => {
    const currentDynamic = dynamicRuntime!;
    const includeStop = fromPhase !== "booted";
    emit?.({
      type: "shutdown:start",
      fromPhase,
      staticStopUnitCount: includeStop ? staticRuntime.stoppableUnitCount() : 0,
      dynamicCount: currentDynamic.mountedCount(),
      staticDisposeUnitCount: staticRuntime.disposableUnitCount(),
    });
    return runTeardown(includeStop, "shutdown", stopSignal);
  };

  return {
    phase(): HostPhase {
      return phase.phase();
    },

    inspect(): HostSnapshot {
      const currentPhase = phase.phase();
      // Synchronous boot can freeze the registry before the host commits "booted".
      const booting = currentPhase === "booting";
      return Object.freeze({
        phase: currentPhase,
        staticPlugins: booting
          ? EMPTY_SNAPSHOT_LIST
          : staticRuntime.pluginIds(),
        services: booting ? EMPTY_SNAPSHOT_LIST : registry.listServices(),
        dynamicPlugins:
          dynamicRuntime?.pluginSnapshots() ?? EMPTY_SNAPSHOT_LIST,
      });
    },

    async boot(
      staticPlugins: readonly StaticPluginDefinition[],
    ): Promise<void> {
      phase.runPreflight("boot()", (p) => p === "created");
      phase.transitionTo("booting");
      try {
        await staticRuntime.boot(staticPlugins);
        dynamicRuntime = createDynamicRuntime(
          registry,
          isReservedStaticPluginId,
          emit,
        );
      } catch (error) {
        phase.transitionTo("stopped");
        emit?.({ type: "boot:end", ok: false, error });
        throw error;
      }

      phase.transitionTo("booted");
      emit?.({ type: "boot:end", ok: true });
    },

    async start(startOptions?: HostStartOptions): Promise<void> {
      const validatedSignal = phase.runPreflight(
        "start()",
        (p) => p === "booted",
        () => validateSignalOptions(startOptions, "host.start(options)"),
      );

      const cancellation = createStartCancellation(validatedSignal);
      const session: ActiveStartSession = {
        cancellation,
        shutdownStopSignal: undefined,
      };
      activeStart = session;

      let outcome: StaticStartOutcome = { ok: true };

      try {
        phase.transitionTo("starting");
        outcome = await staticRuntime.start({
          signal: cancellation.signal,
          isAborted: () => cancellation.isAborted(),
          resolveError: (hookThrew, hookError) =>
            cancellation.resolveUnitError(hookThrew, hookError),
        });
      } catch (error) {
        outcome = { ok: false, error };
      }

      // Clear the active session and perform the final external-signal check + bridge release
      // in the exact same synchronous turn as selecting shutdown preemption, commit, or rollback.
      activeStart = null;
      const canCommit = !cancellation.isShutdownInterrupted() && outcome.ok;
      const lateSignalAbortError = cancellation.finalizeBeforeCommit(canCommit);

      // Path A: preempted by host.shutdown() during "starting" (single control flow).
      if (cancellation.isShutdownInterrupted()) {
        const startAbortError = cancellation.resolveShutdownAbortError();
        let failures: readonly DisposeFailure[] = [];
        let unexpectedError: { readonly value: unknown } | undefined;
        try {
          failures = await executeShutdownTeardown(
            "starting",
            session.shutdownStopSignal,
          );
        } catch (error) {
          unexpectedError = { value: error };
        }
        const shutdownSettlement = prepareShutdownSettlement(
          failures,
          unexpectedError,
        );
        phase.transitionTo("stopped");
        emit?.({ type: "start:end", ok: false, error: startAbortError });
        emit?.({ type: "shutdown:end", failures });
        settleShutdown(shutdownSettlement);
        throw startAbortError;
      }

      // Path B: startup succeeded cleanly.
      if (canCommit && lateSignalAbortError === undefined) {
        phase.transitionTo("running");
        emit?.({ type: "start:end", ok: true });
        return;
      }

      // Path C: startup failed or was aborted by options.signal without shutdown() preemption.
      const primaryError = !outcome.ok ? outcome.error : lateSignalAbortError;

      phase.transitionTo("shutting_down");
      let failures: readonly DisposeFailure[] = [];
      let unexpectedError: { readonly value: unknown } | undefined;
      let finalStartError: unknown = primaryError;
      try {
        const currentDynamic = dynamicRuntime!;
        emit?.({
          type: "start:rollback:start",
          primaryError,
          staticStopUnitCount: staticRuntime.stoppableUnitCount(),
          dynamicCount: currentDynamic.mountedCount(),
          staticDisposeUnitCount: staticRuntime.disposableUnitCount(),
        });
        // Rollback always passes a fresh non-aborted AbortSignal to onStop, never an aborted start signal.
        failures = await runTeardown(true, "rollback", undefined);
        emit?.({
          type: "start:rollback:end",
          failures,
        });
        finalStartError = wrapRollbackError("start()", primaryError, failures);
      } catch (error) {
        unexpectedError = { value: error };
        finalStartError = error;
      }

      // Lazily joined shutdown() only exists if a caller invoked shutdown() during rollback.
      const joinedShutdown = prepareShutdownSettlement(
        failures,
        unexpectedError,
      );
      phase.transitionTo("stopped");
      emit?.({ type: "start:end", ok: false, error: finalStartError });
      settleShutdown(joinedShutdown);
      throw finalStartError;
    },

    mount(plugin: DynamicPluginDefinition): void {
      phase.runSyncMutation("mount()", () => {
        dynamicRuntime!.mount(plugin);
      });
    },

    mountAll(plugins: readonly DynamicPluginDefinition[]): void {
      phase.runSyncMutation("mountAll()", () => {
        dynamicRuntime!.mountAll(plugins);
      });
    },

    unmount(plugin: DynamicPluginDefinition): boolean {
      return phase.runSyncMutation("unmount()", () =>
        dynamicRuntime!.unmount(plugin),
      );
    },

    use<T>(service: ServiceDefinition<T>): T {
      return phase.runSyncRead("use()", () =>
        registry.getRequired<T>(service, "host.use()"),
      );
    },

    tryUse<T>(service: ServiceDefinition<T>): T | undefined {
      return phase.runSyncRead("tryUse()", () =>
        registry.getOptional<T>(service, "host.tryUse()"),
      );
    },

    mountedPlugins(): readonly DynamicPluginDefinition[] {
      return dynamicRuntime
        ? dynamicRuntime.mountedPlugins()
        : Object.freeze([]);
    },

    shutdown(shutdownOptions?: HostShutdownOptions): Promise<void> {
      let stopSignal: AbortSignal | undefined;
      try {
        stopSignal = phase.runPreflight(
          "shutdown()",
          (p) => p !== "booting",
          () =>
            validateSignalOptions(shutdownOptions, "host.shutdown(options)"),
        );
      } catch (error) {
        return Promise.reject(error);
      }

      const current = phase.phase();
      if (current === "stopped") {
        return Promise.resolve();
      }
      if (current === "created") {
        phase.transitionTo("stopped");
        emit?.({
          type: "shutdown:start",
          fromPhase: "created",
          staticStopUnitCount: 0,
          dynamicCount: 0,
          staticDisposeUnitCount: 0,
        });
        void staticRuntime.dispose();
        emit?.({
          type: "shutdown:end",
          failures: [],
        });
        return Promise.resolve();
      }
      if (current === "shutting_down") {
        // Reuse the active shutdown Promise, or lazily materialize one when joining start() rollback.
        return ensureInFlightShutdown().promise;
      }

      // Establish the shared Promise before running observers, abort listeners, or hooks.
      const deferred = ensureInFlightShutdown();
      if (current === "starting") {
        const session = activeStart!;
        session.shutdownStopSignal = stopSignal;
        phase.transitionTo("shutting_down");
        // Fire abort strictly outside the observer guard so abort listeners are never treated as observers.
        session.cancellation.interruptByShutdown();
        return deferred.promise;
      }

      // `runPreflight` already rejected `"booting"`, so only `"booted"` and `"running"` reach here.
      const fromPhase = current === "running" ? "running" : "booted";
      phase.transitionTo("shutting_down");
      void (async () => {
        let failures: readonly DisposeFailure[] = [];
        let unexpectedError: { readonly value: unknown } | undefined;
        try {
          failures = await executeShutdownTeardown(fromPhase, stopSignal);
        } catch (error) {
          unexpectedError = { value: error };
        }
        const shutdownSettlement = prepareShutdownSettlement(
          failures,
          unexpectedError,
        );
        phase.transitionTo("stopped");
        emit?.({
          type: "shutdown:end",
          failures,
        });
        settleShutdown(shutdownSettlement);
      })();

      return deferred.promise;
    },
  };
}
