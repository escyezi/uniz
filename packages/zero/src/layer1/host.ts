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
  ZeroError,
} from "./errors.ts";
import {
  createHostEventEmitter,
  type DynamicPluginSnapshot,
  type HostEventEmitter,
  type HostOptions,
  type HostSnapshot,
  validateHostOptions,
} from "./observer.ts";
import { createHostPhaseController, type HostPhase } from "./phase.ts";
import { createServiceRegistry } from "./registry.ts";
import {
  createStaticRuntime,
  type StaticStartOutcome,
} from "./static_runtime.ts";
import {
  addAbortListenerOnce,
  readAbortSignalAborted,
  tryReadAbortSignalReason,
  validateSignalOptions,
} from "./validate.ts";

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

const EMPTY_DYNAMIC_PLUGINS: readonly DynamicPluginSnapshot[] = Object.freeze(
  [],
);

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
      if (includeStop) {
        const runtimePhase = staticRuntime.phase();
        if (runtimePhase === "running" || runtimePhase === "halting") {
          // Create a fresh per-teardown AbortSignal when omitted so hooks cannot retain shared globals.
          const effectiveSignal = stopSignal ?? new AbortController().signal;
          stopFailures = await staticRuntime.stop(effectiveSignal, reason);
        }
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

  return {
    phase(): HostPhase {
      return phase.phase();
    },

    inspect(): HostSnapshot {
      return Object.freeze({
        phase: phase.phase(),
        staticPlugins: staticRuntime.pluginIds(),
        services: registry.listServices(),
        dynamicPlugins: dynamicRuntime
          ? dynamicRuntime.pluginSnapshots()
          : EMPTY_DYNAMIC_PLUGINS,
      });
    },

    boot(staticPlugins: readonly StaticPluginDefinition[]): Promise<void> {
      return phase.runBoot({
        execute: async () => {
          let input: unknown = staticPlugins;
          let pluginCount = 0;
          let snapshotError: unknown;
          let hasSnapshotError = false;
          if (Array.isArray(staticPlugins)) {
            try {
              const copy = [...staticPlugins];
              input = copy;
              pluginCount = copy.length;
            } catch (error) {
              hasSnapshotError = true;
              snapshotError = error;
            }
          }
          emit?.({
            type: "boot:start",
            pluginCount,
          });
          if (hasSnapshotError) {
            void staticRuntime.dispose();
            throw snapshotError;
          }
          await staticRuntime.boot(input as readonly StaticPluginDefinition[]);
          dynamicRuntime = createDynamicRuntime(
            registry,
            isReservedStaticPluginId,
            emit,
          );
        },
        onSuccess: () => {
          emit?.({ type: "boot:end", ok: true });
        },
        onFailure: (error) => {
          emit?.({ type: "boot:end", ok: false, error });
        },
      });
    },

    start(startOptions?: HostStartOptions): Promise<void> {
      let userSignal: AbortSignal | undefined;
      let startAbortController: AbortController | null = null;
      let detachUserAbort: (() => void) | null = null;
      let shutdownAbortError: ZeroError<"START_ABORTED"> | null = null;
      let shutdownAbortResult: ZeroError<"START_ABORTED"> | undefined;
      let lastHookThrew = false;
      let lastHookError: unknown;

      const isUserSignalAborted = (): boolean =>
        userSignal !== undefined && readAbortSignalAborted(userSignal);

      const buildShutdownAbortError = (
        hookThrew: boolean,
        hookError: unknown,
      ): ZeroError<"START_ABORTED"> => {
        const base =
          shutdownAbortError ??
          new ZeroError(
            "START_ABORTED",
            "Host start() was aborted by shutdown().",
            { details: { reason: "shutdown" } },
          );
        if (hookThrew && !Object.is(hookError, base)) {
          return new ZeroError(
            "START_ABORTED",
            "Host start() was aborted by shutdown().",
            {
              cause: hookError,
              details: { reason: "shutdown" },
            },
          );
        }
        return base;
      };

      const buildSignalAbortError = (
        hookThrew: boolean,
        hookError: unknown,
      ): ZeroError<"START_ABORTED"> => {
        const reasonResult = userSignal
          ? tryReadAbortSignalReason(userSignal)
          : { ok: false as const };
        const hasCause = hookThrew || reasonResult.ok;
        const cause =
          hookThrew &&
          (!reasonResult.ok || !Object.is(hookError, reasonResult.reason))
            ? hookError
            : reasonResult.ok
              ? reasonResult.reason
              : undefined;
        return new ZeroError(
          "START_ABORTED",
          "Host start() was aborted by signal.",
          hasCause
            ? { cause, details: { reason: "signal" } }
            : { details: { reason: "signal" } },
        );
      };

      const cleanupStartHandles = (): void => {
        detachUserAbort?.();
        detachUserAbort = null;
        startAbortController = null;
        userSignal = undefined;
      };

      return phase.runStart<AbortSignal | undefined>({
        validateOptions: () =>
          validateSignalOptions(startOptions, "host.start(options)"),
        execute: async (validatedSignal, controls) => {
          startAbortController = new AbortController();
          if (validatedSignal !== undefined) {
            userSignal = validatedSignal;
            if (readAbortSignalAborted(validatedSignal)) {
              const reasonResult = tryReadAbortSignalReason(validatedSignal);
              startAbortController.abort(
                reasonResult.ok ? reasonResult.reason : undefined,
              );
            } else {
              const controller = startAbortController;
              const sig = validatedSignal;
              detachUserAbort = addAbortListenerOnce(sig, () => {
                const reasonResult = tryReadAbortSignalReason(sig);
                controller.abort(
                  reasonResult.ok ? reasonResult.reason : undefined,
                );
              });
            }
          }

          controls.setInterrupt(() => {
            shutdownAbortError = new ZeroError(
              "START_ABORTED",
              "Host start() was aborted by shutdown().",
              { details: { reason: "shutdown" } },
            );
            startAbortController?.abort(shutdownAbortError);
          });

          const outcome: StaticStartOutcome = await staticRuntime.start({
            signal: startAbortController.signal,
            isAborted: () =>
              controls.isShutdownInterrupted() || isUserSignalAborted(),
            resolveError: (hookThrew, hookError) => {
              if (controls.isShutdownInterrupted()) {
                shutdownAbortResult = buildShutdownAbortError(
                  hookThrew,
                  hookError,
                );
                return shutdownAbortResult;
              }
              if (isUserSignalAborted()) {
                return buildSignalAbortError(hookThrew, hookError);
              }
              return hookError;
            },
          });

          if (!outcome.ok) {
            lastHookThrew = outcome.hookThrew;
            lastHookError = outcome.hookError;
            // Detach userSignal bridge immediately once startup failed so a late
            // timeout during rollback never reclassifies a real startup error.
            cleanupStartHandles();
            return { ok: false, primaryError: outcome.error };
          }

          // Defer the final external-signal check and bridge release to `finalizeExecute`
          // so they happen in the exact same synchronous turn as transitioning to "running".
          return { ok: true };
        },
        finalizeExecute: (canCommit) => {
          try {
            if (canCommit && isUserSignalAborted()) {
              return {
                ok: false,
                primaryError: buildSignalAbortError(false, undefined),
              };
            }
            return undefined;
          } finally {
            cleanupStartHandles();
          }
        },
        onSuccess: () => {
          emit?.({ type: "start:end", ok: true });
        },
        rollback: async (primaryError) => {
          const currentDynamic = dynamicRuntime!;
          emit?.({
            type: "start:rollback:start",
            primaryError,
            staticStopUnitCount: staticRuntime.stoppableUnitCount(),
            dynamicCount: currentDynamic.mountedCount(),
            staticDisposeUnitCount: staticRuntime.disposableUnitCount(),
          });
          // Rollback always passes a fresh non-aborted AbortSignal to onStop, never an aborted start signal.
          const failures = await runTeardown(true, "rollback", undefined);
          emit?.({
            type: "start:rollback:end",
            failures,
          });
          const finalStartError = wrapRollbackError(
            "start()",
            primaryError,
            failures,
          );
          if (failures.length > 0) {
            return {
              startError: finalStartError,
              hasShutdownError: true,
              shutdownError: createDisposeError("shutdown()", failures),
            };
          }
          return {
            startError: finalStartError,
            hasShutdownError: false,
          };
        },
        onRollbackStopped: (finalStartError) => {
          emit?.({ type: "start:end", ok: false, error: finalStartError });
        },
        resolveShutdownAbortError: () =>
          shutdownAbortResult ??
          buildShutdownAbortError(lastHookThrew, lastHookError),
        onShutdownInterruptedStopped: (startAbortError) => {
          emit?.({ type: "start:end", ok: false, error: startAbortError });
        },
      });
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
      let shutdownFailures: readonly DisposeFailure[] = [];
      return phase.runShutdown<AbortSignal | undefined>({
        validateOptions: () =>
          validateSignalOptions(shutdownOptions, "host.shutdown(options)"),
        onCreated: () => {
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
        },
        teardown: async (fromPhase, stopSignal) => {
          const currentDynamic = dynamicRuntime!;
          const includeStop = fromPhase !== "booted";
          emit?.({
            type: "shutdown:start",
            fromPhase,
            staticStopUnitCount: includeStop
              ? staticRuntime.stoppableUnitCount()
              : 0,
            dynamicCount: currentDynamic.mountedCount(),
            staticDisposeUnitCount: staticRuntime.disposableUnitCount(),
          });
          shutdownFailures = await runTeardown(
            includeStop,
            "shutdown",
            stopSignal,
          );
          if (shutdownFailures.length > 0) {
            throw createDisposeError("shutdown()", shutdownFailures);
          }
        },
        onStopped: () => {
          emit?.({
            type: "shutdown:end",
            failures: shutdownFailures,
          });
        },
      });
    },
  };
}
