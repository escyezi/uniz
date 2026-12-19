import type {
  DynamicPluginDefinition,
  ServiceDefinition,
  StaticPluginDefinition,
} from "../layer0/index.ts";
import {
  createDynamicRuntime,
  type DynamicRuntime,
} from "./dynamic_runtime.ts";
import { createDisposeError, type DisposeFailure } from "./errors.ts";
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
import { createStaticRuntime } from "./static_runtime.ts";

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

/**
 * In-memory runtime host for `@escyezi/zero` static and dynamic plugins.
 * Orchestrates static boot (validate -> plan -> sequential async execute -> freeze bindings),
 * synchronous dynamic hot-swapping (`mount` / `mountAll` / `unmount`), two-phase reverse `shutdown`,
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
   * Boots static plugins in deterministic topological order and freezes the service binding table.
   * Rolls back any started units in reverse topological order (LIFO hooks per unit) and transitions
   * to `"stopped"` on any failure.
   *
   * @throws {ZeroError} When called outside `"created"`, inside an observer callback, or when validation, planning, execution, or rollback fails.
   */
  boot(staticPlugins: readonly StaticPluginDefinition[]): Promise<void>;

  /**
   * Synchronously mounts a single dynamic plugin against the frozen service binding table.
   * Rolls back the plugin's registered `onDispose` hooks in LIFO order on failure.
   *
   * @throws {ZeroError} When called outside `"running"`, re-entered synchronously or from an observer callback, or when validation/mount/rollback fails.
   */
  mount(plugin: DynamicPluginDefinition): void;

  /**
   * Atomically mounts a batch of dynamic plugins synchronously.
   * Pre-validates the entire batch with zero side effects before mounting in order;
   * if any plugin fails, rolls back that plugin and reverse-unmounts all earlier plugins in the batch.
   *
   * @throws {ZeroError} When called outside `"running"`, re-entered synchronously or from an observer callback, or when validation/mount/rollback fails.
   */
  mountAll(plugins: readonly DynamicPluginDefinition[]): void;

  /**
   * Synchronously unmounts a dynamic plugin addressed by object reference.
   * Returns `true` when the plugin was mounted and unmounted, or `false` when not currently mounted.
   *
   * @throws {ZeroError} When called outside `"running"`, re-entered synchronously or from an observer callback, `plugin` is invalid, or cleanup fails.
   */
  unmount(plugin: DynamicPluginDefinition): boolean;

  /**
   * Reads a static service instance from the frozen binding table by `ServiceDefinition` object reference.
   *
   * @throws {ZeroError} When called outside `"running"`, inside an observer callback, `service` is invalid, or no provider exists.
   */
  use<T>(service: ServiceDefinition<T>): T;

  /**
   * Reads a static service instance from the frozen binding table by `ServiceDefinition` object reference,
   * or returns `undefined` if no provider exists.
   *
   * @throws {ZeroError} When called outside `"running"`, inside an observer callback, or `service` is invalid.
   */
  tryUse<T>(service: ServiceDefinition<T>): T | undefined;

  /** Returns a frozen snapshot of currently mounted dynamic plugins in mount order. */
  mountedPlugins(): readonly DynamicPluginDefinition[];

  /**
   * Performs two-phase reverse shutdown:
   * 1. Synchronously unmounts all mounted dynamic plugins in reverse mount order;
   * 2. Asynchronously disposes all static boot units in reverse topological order (LIFO hooks per unit).
   * Idempotent in `"created"` and `"stopped"`, and shares an in-flight Promise during `"shutting_down"`.
   *
   * @throws {ZeroError} When called during `"booting"`, re-entered synchronously or from an observer callback, or when any cleanup hook fails (`DISPOSE_FAILED`).
   */
  shutdown(): Promise<void>;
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

    shutdown(): Promise<void> {
      let shutdownFailures: readonly DisposeFailure[] = [];
      return phase.runShutdown({
        onCreated: () => {
          emit?.({
            type: "shutdown:start",
            fromPhase: "created",
            dynamicCount: 0,
            staticDisposeUnitCount: 0,
          });
          void staticRuntime.dispose();
          emit?.({
            type: "shutdown:end",
            failures: [],
          });
        },
        teardown: async () => {
          const currentDynamic = dynamicRuntime!;
          emit?.({
            type: "shutdown:start",
            fromPhase: "running",
            dynamicCount: currentDynamic.mountedCount(),
            staticDisposeUnitCount: staticRuntime.disposableUnitCount(),
          });
          let dynamicFailures: readonly DisposeFailure[] = [];
          let staticFailures: readonly DisposeFailure[] = [];
          try {
            dynamicFailures = currentDynamic.dispose();
          } finally {
            dynamicRuntime = null;
            staticFailures = await staticRuntime.dispose();
          }
          shutdownFailures = [...dynamicFailures, ...staticFailures];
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
