import type { DynamicPluginDefinition } from "../layer0/index.ts";
import {
  createDisposeError,
  type DynamicDisposeFailure,
  wrapRollbackError,
  ZeroError,
} from "./errors.ts";
import {
  type ActiveOperationSnapshot,
  type DynamicPluginSnapshot,
  freezeActiveOperation,
  type HostEventEmitter,
} from "./observer.ts";
import type { ReadonlyServiceRegistry } from "./registry.ts";
import {
  createMountScope,
  runSyncDisposeHooks,
  type SyncDisposeHook,
} from "./scope.ts";
import {
  assertArray,
  assertNotThenable,
  type ValidatedPlugin,
  validateDynamicPlugin,
} from "./validate.ts";

/** Monotonic lifecycle phase of `DynamicRuntime`. */
export type DynamicRuntimePhase = "active" | "disposing" | "disposed";

/** Pure-data observability projection of `DynamicRuntime`. */
export interface DynamicRuntimeSnapshot {
  readonly dynamicPlugins: readonly DynamicPluginSnapshot[];
  readonly activeOperation?: ActiveOperationSnapshot;
}

interface MountedDynamicPlugin {
  readonly plugin: DynamicPluginDefinition;
  readonly id: string;
  readonly hooks: readonly SyncDisposeHook[];
}

/**
 * Manages the synchronous dynamic plugin lifecycle (`active -> disposing -> disposed`):
 * non-reentrant single and atomic batch mounting with LIFO rollback, reference-addressed
 * unmounting, frozen mounted-list snapshots, and reverse-order synchronous disposal.
 */
export interface DynamicRuntime {
  /** Returns the current dynamic runtime lifecycle phase. */
  phase(): DynamicRuntimePhase;

  /** Returns the number of currently mounted dynamic plugins. */
  mountedCount(): number;

  /** Returns a deeply frozen pure-data snapshot of mounted dynamic plugins and active work. */
  inspect(): DynamicRuntimeSnapshot;

  /**
   * Synchronously mounts a single dynamic plugin, rolling back its hooks on failure.
   *
   * @throws {ZeroError} With `INVALID_PHASE`, `REENTRANT_OPERATION`, `INVALID_ARGUMENT`, `DUPLICATE_PLUGIN`, `ASYNC_NOT_SUPPORTED`, or `ROLLBACK_FAILED`.
   */
  mount(plugin: DynamicPluginDefinition): void;

  /**
   * Atomically mounts a batch of dynamic plugins with zero-side-effect preflight and reverse rollback.
   *
   * @throws {ZeroError} With `INVALID_PHASE`, `REENTRANT_OPERATION`, `INVALID_ARGUMENT`, `DUPLICATE_PLUGIN`, `ASYNC_NOT_SUPPORTED`, or `ROLLBACK_FAILED`.
   */
  mountAll(plugins: readonly DynamicPluginDefinition[]): void;

  /**
   * Synchronously unmounts a mounted dynamic plugin by object reference.
   * Returns `false` if not mounted (after validating `plugin`), or `true` when unmounted cleanly.
   *
   * @throws {ZeroError} With `INVALID_PHASE`, `REENTRANT_OPERATION`, `INVALID_ARGUMENT`, or `DISPOSE_FAILED`.
   */
  unmount(plugin: DynamicPluginDefinition): boolean;

  /** Returns a fresh frozen snapshot of currently mounted dynamic plugins in mount order. */
  mountedPlugins(): readonly DynamicPluginDefinition[];

  /**
   * Synchronously unmounts all currently mounted dynamic plugins in reverse mount order (best-effort),
   * transitions to `"disposed"`, and returns all attributed dispose failures in occurrence order.
   * Idempotent once `"disposed"`.
   *
   * @throws {ZeroError} With `INVALID_PHASE` when called during `"disposing"`, or `REENTRANT_OPERATION` when called during a sync mount/unmount callback.
   */
  dispose(): readonly DynamicDisposeFailure[];
}

/**
 * Creates an isolated `DynamicRuntime` reading static services from `registry`,
 * optionally checking `isReservedPluginId` to avoid colliding with active static plugin ids,
 * and optionally emitting lifecycle events to `emit`.
 */
export function createDynamicRuntime(
  registry: ReadonlyServiceRegistry,
  isReservedPluginId?: (id: string) => boolean,
  emit?: HostEventEmitter,
): DynamicRuntime {
  let currentPhase: DynamicRuntimePhase = "active";
  let busy = false;
  const mounted = new Map<DynamicPluginDefinition, MountedDynamicPlugin>();
  const mountedIds = new Set<string>();
  let activeOperation: ActiveOperationSnapshot | undefined;

  const runExclusive = <T>(operation: string, fn: () => T): T => {
    if (currentPhase !== "active") {
      throw new ZeroError(
        "INVALID_PHASE",
        `Cannot call ${operation} while dynamic runtime phase is "${currentPhase}".`,
        { details: { operation, phase: currentPhase } },
      );
    }
    if (busy) {
      throw new ZeroError(
        "REENTRANT_OPERATION",
        `Cannot call ${operation} re-entrantly during a synchronous plugin callback.`,
        { details: { operation, phase: currentPhase } },
      );
    }
    busy = true;
    try {
      return fn();
    } finally {
      busy = false;
    }
  };

  const detach = (
    entry: MountedDynamicPlugin,
    reason: "unmount" | "rollback" | "shutdown",
  ): DynamicDisposeFailure[] => {
    const prevActive = activeOperation;
    activeOperation = {
      kind: "dynamic_unmount",
      pluginId: entry.id,
      reason,
    };
    try {
      emit?.({
        type: "dynamic:unmount:start",
        pluginId: entry.id,
        reason,
        hookCount: entry.hooks.length,
      });
      mounted.delete(entry.plugin);
      mountedIds.delete(entry.id);
      const failures = runSyncDisposeHooks(entry.hooks, entry.id);
      activeOperation = prevActive;
      emit?.({
        type: "dynamic:unmount:end",
        pluginId: entry.id,
        reason,
        failures,
      });
      return failures;
    } finally {
      activeOperation = prevActive;
    }
  };

  const mountBatch = (
    rawPlugins: readonly DynamicPluginDefinition[],
    mode: "mount" | "mountAll",
  ): void => {
    const validated: ValidatedPlugin<
      DynamicPluginDefinition,
      DynamicPluginDefinition["mount"]
    >[] = [];
    const batchRefs = new Set<DynamicPluginDefinition>();
    const batchIds = new Set<string>();

    for (const rawPlugin of rawPlugins) {
      const vp = validateDynamicPlugin(rawPlugin);
      if (mounted.has(vp.ref) || batchRefs.has(vp.ref)) {
        throw new ZeroError(
          "DUPLICATE_PLUGIN",
          mode === "mount"
            ? `Dynamic plugin "${vp.id}" is already mounted.`
            : `Dynamic plugin "${vp.id}" is already mounted or duplicated in mountAll().`,
          {
            details: {
              pluginId: vp.id,
              kind: "dynamic",
              sameReference: true,
            },
          },
        );
      }
      if (
        isReservedPluginId?.(vp.id) === true ||
        mountedIds.has(vp.id) ||
        batchIds.has(vp.id)
      ) {
        throw new ZeroError(
          "DUPLICATE_PLUGIN",
          mode === "mount"
            ? `Plugin id "${vp.id}" is already active in this host.`
            : `Plugin id "${vp.id}" is already active or duplicated in mountAll().`,
          {
            details: {
              pluginId: vp.id,
              kind: "dynamic",
              sameReference: false,
            },
          },
        );
      }
      batchRefs.add(vp.ref);
      batchIds.add(vp.id);
      validated.push(vp);
    }

    if (validated.length === 0) {
      return;
    }

    const batch = mode === "mountAll";
    const batchMounted: MountedDynamicPlugin[] = [];
    for (const vp of validated) {
      const scope = createMountScope(vp.id, registry);
      activeOperation = {
        kind: "dynamic_mount",
        pluginId: vp.id,
        batch,
      };
      try {
        emit?.({
          type: "dynamic:mount:start",
          pluginId: vp.id,
          batch,
        });
        try {
          try {
            const result: unknown = vp.fn(scope.ctx);
            assertNotThenable(result, `Dynamic plugin "${vp.id}" mount()`, {
              pluginId: vp.id,
            });
          } finally {
            scope.revoke();
          }
        } catch (primaryError) {
          const ownFailures = runSyncDisposeHooks(scope.hooks, vp.id);
          activeOperation = undefined;
          emit?.({
            type: "dynamic:mount:end",
            pluginId: vp.id,
            batch,
            ok: false,
            error: primaryError,
            rollbackFailures: ownFailures,
          });
          const allFailures: DynamicDisposeFailure[] = [...ownFailures];
          for (let i = batchMounted.length - 1; i >= 0; i--) {
            allFailures.push(...detach(batchMounted[i]!, "rollback"));
          }
          const failureOp =
            mode === "mount"
              ? `mount("${vp.id}")`
              : `mountAll() at plugin "${vp.id}"`;
          throw wrapRollbackError(failureOp, primaryError, allFailures);
        }

        const entry: MountedDynamicPlugin = {
          plugin: vp.ref,
          id: vp.id,
          hooks: scope.hooks,
        };
        mounted.set(vp.ref, entry);
        mountedIds.add(vp.id);
        batchMounted.push(entry);
        activeOperation = undefined;
        emit?.({
          type: "dynamic:mount:end",
          pluginId: vp.id,
          batch,
          ok: true,
          disposeHookCount: scope.hooks.length,
        });
      } finally {
        activeOperation = undefined;
      }
    }
  };

  return {
    phase(): DynamicRuntimePhase {
      return currentPhase;
    },

    mountedCount(): number {
      return mounted.size;
    },

    inspect(): DynamicRuntimeSnapshot {
      const dynamicPlugins = Object.freeze(
        [...mounted.values()].map((entry) =>
          Object.freeze({
            pluginId: entry.id,
            disposeHookCount: entry.hooks.length,
          }),
        ),
      );
      const frozenActive = freezeActiveOperation(activeOperation);
      return Object.freeze({
        dynamicPlugins,
        ...(frozenActive !== undefined
          ? { activeOperation: frozenActive }
          : {}),
      });
    },

    mount(plugin: DynamicPluginDefinition): void {
      runExclusive("mount()", () => {
        mountBatch([plugin], "mount");
      });
    },

    mountAll(plugins: readonly DynamicPluginDefinition[]): void {
      runExclusive("mountAll()", () => {
        const list = assertArray<DynamicPluginDefinition>(
          plugins,
          "mountAll(plugins)",
        );
        mountBatch(list, "mountAll");
      });
    },

    unmount(plugin: DynamicPluginDefinition): boolean {
      return runExclusive("unmount()", () => {
        // Look up by mounted object reference first so already-mounted plugins cannot be locked in
        // by later external mutations or one-shot getters on unfrozen descriptors.
        const entry = mounted.get(plugin);
        if (!entry) {
          validateDynamicPlugin(plugin);
          return false;
        }

        const failures = detach(entry, "unmount");
        if (failures.length > 0) {
          throw createDisposeError(`unmount("${entry.id}")`, failures);
        }
        return true;
      });
    },

    mountedPlugins(): readonly DynamicPluginDefinition[] {
      return Object.freeze([...mounted.keys()]);
    },

    dispose(): readonly DynamicDisposeFailure[] {
      if (currentPhase === "disposed") {
        return [];
      }
      if (currentPhase !== "active") {
        throw new ZeroError(
          "INVALID_PHASE",
          `Cannot dispose dynamic runtime while phase is "${currentPhase}".`,
          {
            details: {
              operation: "dynamicRuntime.dispose()",
              phase: currentPhase,
            },
          },
        );
      }
      if (busy) {
        throw new ZeroError(
          "REENTRANT_OPERATION",
          "Cannot dispose dynamic runtime re-entrantly during a synchronous plugin callback.",
          {
            details: {
              operation: "dynamicRuntime.dispose()",
              phase: currentPhase,
            },
          },
        );
      }

      currentPhase = "disposing";
      busy = true;
      const disposeFailures: DynamicDisposeFailure[] = [];
      try {
        const entries = [...mounted.values()];
        for (let i = entries.length - 1; i >= 0; i--) {
          disposeFailures.push(...detach(entries[i]!, "shutdown"));
        }
        return disposeFailures;
      } finally {
        mounted.clear();
        mountedIds.clear();
        activeOperation = undefined;
        busy = false;
        currentPhase = "disposed";
      }
    },
  };
}
