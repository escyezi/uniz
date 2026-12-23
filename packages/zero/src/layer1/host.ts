import type { ServiceDefinition } from "../layer0/index.ts";
import { type CollectedPlugin, collectPlugins } from "./collector.ts";
import * as mountRuntime from "./mount_runtime.ts";
import { planBoot } from "./planner.ts";
import { createPluginRegistry, type PendingPlugin } from "./plugin_registry.ts";
import {
  createDisposeError,
  type DisposeFailure,
  wrapRollbackError,
  ZeroError,
} from "./errors.ts";
import {
  buildBootPlanDescriptors,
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
import { createUnitRuntime, type StartOutcome } from "./unit_runtime.ts";
import {
  assertArray,
  assertValidId,
  type PluginDefinition,
  validateSignalOptions,
} from "./validate.ts";

export type {
  BootDepSnapshot,
  BootOptDepSnapshot,
  BootUnitDescriptor,
  PluginSnapshot,
  HostEvent,
  HostOptions,
  HostSnapshot,
  ServiceSnapshot,
  UnitIdentity,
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

/** In-memory host for service, task and extension declarations. */
export interface Host {
  /** Current monotonic lifecycle phase. */
  phase(): HostPhase;

  /** Deeply frozen committed state, safe to read even during observer callbacks. */
  inspect(): HostSnapshot;

  /**
   * Collects declarations once, runs the boot plan and mounts initial extensions.
   * Use `inspect().plugins` to see which plugins are removable.
   * @throws {ZeroError} For invalid input, phase, graph or failed rollback. Rejects with the original error on clean rollback.
   */
  boot(plugins: readonly PluginDefinition[]): Promise<void>;

  /**
   * Activates units in topological order. Shutdown interrupts startup after the current hook settles.
   * @throws {ZeroError} For invalid options, phase, cancellation, or failed rollback.
   */
  start(options?: HostStartOptions): Promise<void>;

  /**
   * Mounts one pure extension synchronously.
   * @throws {ZeroError} For an invalid phase, definition, declaration, or failed rollback.
   */
  mount(plugin: PluginDefinition): void;

  /**
   * Publishes a batch of pure extensions together after all callbacks succeed.
   * @throws {ZeroError} For an invalid phase, definition, declaration, or failed rollback.
   */
  mountAll(plugins: readonly PluginDefinition[]): void;

  /**
   * Detaches the current pure extension with this ID, even after a remount.
   * Returns true after successful cleanup or false if the ID is absent.
   * @throws {ZeroError} With `PLUGIN_NOT_REMOVABLE` for a plugin with boot units,
   * `DISPOSE_FAILED` after detachment if cleanup fails, or for an invalid ID, phase or re-entry.
   */
  unmount(pluginId: string): boolean;

  /**
   * Reads a bound service by token reference.
   * @throws {ZeroError} For an invalid phase, invalid token or missing service.
   */
  use<T>(service: ServiceDefinition<T>): T;

  /**
   * Reads a service if bound.
   * @throws {ZeroError} For an invalid phase or token.
   */
  tryUse<T>(service: ServiceDefinition<T>): T | undefined;

  /**
   * Stops entered units, unmounts extensions, then releases boot resources.
   * Shutting down before start skips stop hooks. During startup the active hook
   * receives an abort signal and settles before teardown begins.
   * Concurrent callers share the same Promise. Repeated shutdown is idempotent.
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
  const unitRuntime = createUnitRuntime(registry, emit);
  const plugins = createPluginRegistry();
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

  function stageMounts(
    batch: readonly CollectedPlugin[],
    pending: PendingPlugin[],
    operation: "boot" | "mount" | "mountAll",
  ): void {
    for (const { pluginId, ref, units, extensions } of batch) {
      if (extensions.length === 0) {
        pending.push({ pluginId, ref, removable: false, mount: undefined });
        continue;
      }
      const result = mountRuntime.mount(
        pluginId,
        extensions,
        registry,
        operation !== "mount",
        emit,
      );
      // Include the current, potentially partial scope in reverse rollback.
      pending.push({
        pluginId,
        ref,
        removable: units.length === 0,
        mount: result.record,
      });
      if (!result.ok) throw result.error;
    }
  }

  function rollbackMounts(pending: PendingPlugin[]): DisposeFailure[] {
    const failures: DisposeFailure[] = [];
    while (pending.length) {
      const { mount } = pending.pop()!;
      if (mount)
        failures.push(...mountRuntime.unmount(mount, "rollback", emit));
    }
    return failures;
  }

  function mountPlugins(
    inputs: readonly PluginDefinition[],
    operation: "mount" | "mountAll",
  ): void {
    const snapshot = assertArray<PluginDefinition>(inputs, operation + "()");
    const batch = collectPlugins(
      plugins.validateBatch(snapshot, operation),
      operation,
      emit,
    );
    const resident = batch.find((p) => p.units.length > 0);
    if (resident)
      throw new ZeroError(
        "PLUGIN_REQUIRES_BOOT",
        `Plugin "${resident.pluginId}" declares a service or task and requires boot().`,
        {
          details: { operation, pluginId: resident.pluginId },
        },
      );
    const pending: PendingPlugin[] = [];
    try {
      stageMounts(batch, pending, operation);
    } catch (error) {
      throw wrapRollbackError(operation + "()", error, rollbackMounts(pending));
    }
    plugins.commit(pending);
  }

  const runTeardown = async (
    includeStop: boolean,
    reason: "rollback" | "shutdown",
    stopSignal: AbortSignal | undefined,
  ): Promise<readonly DisposeFailure[]> => {
    const failures: DisposeFailure[] = [];
    try {
      if (includeStop) {
        const signal = stopSignal ?? new AbortController().signal;
        failures.push(...(await unitRuntime.stop(signal, reason)));
      }
    } finally {
      try {
        for (const record of plugins.detachMounts()) {
          failures.push(...mountRuntime.unmount(record, reason, emit));
        }
      } finally {
        try {
          failures.push(...(await unitRuntime.dispose(reason)));
        } finally {
          plugins.clear();
          registry.clear();
        }
      }
    }
    return failures;
  };

  const executeShutdownTeardown = async (
    fromPhase: "booted" | "starting" | "running",
    stopSignal: AbortSignal | undefined,
  ): Promise<readonly DisposeFailure[]> => {
    const includeStop = fromPhase !== "booted";
    emit?.({
      type: "shutdown:start",
      fromPhase,
      stopUnitCount: includeStop ? unitRuntime.stoppableUnitCount() : 0,
      mountCount: plugins.mountedCount(),
      disposeUnitCount: unitRuntime.disposableUnitCount(),
    });
    return runTeardown(includeStop, "shutdown", stopSignal);
  };

  return {
    phase(): HostPhase {
      return phase.phase();
    },

    inspect(): HostSnapshot {
      const currentPhase = phase.phase();
      const hidden = currentPhase === "booting";
      return Object.freeze({
        phase: currentPhase,
        plugins: hidden ? EMPTY_SNAPSHOT_LIST : plugins.snapshots(),
        services: hidden ? EMPTY_SNAPSHOT_LIST : registry.listServices(),
      });
    },

    async boot(inputs) {
      phase.runPreflight("boot()", (p) => p === "created");
      phase.transitionTo("booting");
      const pending: PendingPlugin[] = [];
      let executing = false;
      try {
        // A throwing iterator must still yield a paired boot:start / boot:end.
        let snapshot: readonly PluginDefinition[] = [];
        try {
          snapshot = assertArray<PluginDefinition>(inputs, "boot(plugins)");
        } finally {
          emit?.({ type: "boot:start", pluginCount: snapshot.length });
        }
        const batch = collectPlugins(
          plugins.validateBatch(snapshot, "boot"),
          "boot",
          emit,
        );
        const plan = planBoot(batch.flatMap((plugin) => plugin.units));
        emit?.({
          type: "boot:plan",
          pluginIds: batch.map((plugin) => plugin.pluginId),
          units: buildBootPlanDescriptors(plan),
        });
        executing = true;
        await unitRuntime.execute(plan);
        registry.freeze();
        stageMounts(batch, pending, "boot");
        plugins.commit(pending);
      } catch (primaryError) {
        if (executing)
          emit?.({
            type: "boot:rollback:start",
            primaryError,
            unitCount: unitRuntime.disposableUnitCount(),
            mountCount: pending.filter((entry) => entry.mount).length,
          });
        const failures = rollbackMounts(pending);
        try {
          failures.push(...(await unitRuntime.dispose("rollback")));
        } finally {
          plugins.clear();
          registry.clear();
        }
        if (executing) emit?.({ type: "boot:rollback:end", failures });
        const error = wrapRollbackError("boot()", primaryError, failures);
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

      let outcome: StartOutcome = { ok: true };

      try {
        phase.transitionTo("starting");
        outcome = await unitRuntime.start({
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
        emit?.({
          type: "start:rollback:start",
          primaryError,
          stopUnitCount: unitRuntime.stoppableUnitCount(),
          mountCount: plugins.mountedCount(),
          disposeUnitCount: unitRuntime.disposableUnitCount(),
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

    mount(plugin) {
      phase.runSyncMutation("mount()", () => mountPlugins([plugin], "mount"));
    },
    mountAll(inputs) {
      phase.runSyncMutation("mountAll()", () =>
        mountPlugins(inputs, "mountAll"),
      );
    },
    unmount(pluginId) {
      return phase.runSyncMutation("unmount()", () => {
        const id = assertValidId(pluginId, "unmount()", "pluginId");
        const record = plugins.detach(id);
        if (!record) return false;
        const failures = mountRuntime.unmount(record, "unmount", emit);
        if (failures.length)
          throw createDisposeError(`unmount("${record.pluginId}")`, failures);
        return true;
      });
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
          stopUnitCount: 0,
          mountCount: 0,
          disposeUnitCount: 0,
        });
        void unitRuntime.dispose();
        plugins.clear();
        registry.clear();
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
