import type { StaticPluginDefinition } from "../layer0/index.ts";
import {
  type StaticDisposeFailure,
  wrapRollbackError,
  ZeroError,
} from "./errors.ts";
import {
  type ActiveOperationSnapshot,
  type BootUnitDescriptor,
  type BootUnitSnapshot,
  type BootUnitStatus,
  freezeActiveOperation,
  type HostEventEmitter,
  type ServiceSnapshot,
} from "./observer.ts";
import { type BootUnit, planStaticBoot } from "./planner.ts";
import type { ServiceRegistry } from "./registry.ts";
import {
  type AsyncDisposeHook,
  createBootCollector,
  createBootUnitScope,
  runAsyncDisposeHooks,
} from "./scope.ts";
import {
  assertArray,
  assertNotThenable,
  getThenMethod,
  type ValidatedPlugin,
  validateStaticPlugin,
} from "./validate.ts";

/** Monotonic lifecycle phase of `StaticRuntime`. */
export type StaticRuntimePhase =
  "idle" | "booting" | "active" | "disposing" | "disposed";

/** Pure-data observability projection of `StaticRuntime`. */
export interface StaticRuntimeSnapshot {
  readonly staticPlugins: readonly string[];
  readonly bootUnits: readonly BootUnitSnapshot[];
  readonly services: readonly ServiceSnapshot[];
  readonly activeOperation?: ActiveOperationSnapshot;
}

/**
 * Manages the static plugin lifecycle: validation, synchronous registration collection,
 * zero-side-effect topological planning, sequential sync/async unit execution, binding freeze,
 * failure rollback, and reverse-topological async disposal.
 */
export interface StaticRuntime {
  /** Returns the current static runtime lifecycle phase. */
  phase(): StaticRuntimePhase;

  /** Reports whether `id` is currently reserved by an active static plugin. */
  hasPluginId(id: string): boolean;

  /** Returns the number of static boot units currently holding registered `onDispose` hooks. */
  disposableUnitCount(): number;

  /** Returns a deeply frozen pure-data snapshot of static plugins, boot units, services, and active work. */
  inspect(): StaticRuntimeSnapshot;

  /**
   * Boots static plugins in deterministic topological order and freezes `registry`.
   * Rolls back all started units in strict reverse topological + LIFO order and transitions to
   * `"disposed"` on any failure.
   */
  boot(staticPlugins: readonly StaticPluginDefinition[]): Promise<void>;

  /**
   * Disposes all static unit cleanup stacks in reverse topological + LIFO order, clears the
   * binding registry and reserved plugin ids, and transitions to `"disposed"`.
   * - In `"idle"`, clears synchronously without awaiting and resolves `[]`;
   * - In `"disposed"`, resolves `[]` idempotently;
   * - In `"booting"` or `"disposing"`, rejects with `INVALID_PHASE`;
   * - In `"active"`, returns all attributed dispose failures in occurrence order without throwing (best-effort).
   */
  dispose(): Promise<readonly StaticDisposeFailure[]>;
}

type ValidatedStaticPlugin = ValidatedPlugin<
  StaticPluginDefinition,
  StaticPluginDefinition["register"]
>;

interface TrackedBootUnit {
  readonly unit: BootUnit;
  readonly descriptor: BootUnitDescriptor;
  status: BootUnitStatus;
  bound: boolean;
  hooks: readonly AsyncDisposeHook[];
}

const EMPTY_PLUGIN_IDS: ReadonlySet<string> = new Set();
const EMPTY_STRING_LIST: readonly string[] = Object.freeze([]);

function validateStaticPlugins(
  staticPlugins: readonly StaticPluginDefinition[],
): {
  readonly validatedPlugins: readonly ValidatedStaticPlugin[];
  readonly pluginIds: ReadonlySet<string>;
  readonly pluginIdList: readonly string[];
} {
  const list = assertArray<StaticPluginDefinition>(
    staticPlugins,
    "boot(staticPlugins)",
  );

  const validatedPlugins: ValidatedStaticPlugin[] = [];
  const seenPluginRefs = new Set<StaticPluginDefinition>();
  const seenPluginIds = new Set<string>();
  const pluginIdList: string[] = [];

  for (const rawPlugin of list) {
    const vp = validateStaticPlugin(rawPlugin);
    if (seenPluginRefs.has(vp.ref)) {
      throw new ZeroError(
        "DUPLICATE_PLUGIN",
        `Static plugin "${vp.id}" cannot be registered more than once.`,
        {
          details: {
            pluginId: vp.id,
            kind: "static",
            sameReference: true,
          },
        },
      );
    }
    if (seenPluginIds.has(vp.id)) {
      throw new ZeroError(
        "DUPLICATE_PLUGIN",
        `Static plugin id "${vp.id}" is already registered.`,
        {
          details: {
            pluginId: vp.id,
            kind: "static",
            sameReference: false,
          },
        },
      );
    }
    seenPluginRefs.add(vp.ref);
    seenPluginIds.add(vp.id);
    pluginIdList.push(vp.id);
    validatedPlugins.push(vp);
  }

  return {
    validatedPlugins,
    pluginIds: seenPluginIds,
    pluginIdList: Object.freeze(pluginIdList),
  };
}

/** Creates an isolated `StaticRuntime` writing into and freezing the supplied `ServiceRegistry`. */
export function createStaticRuntime(
  registry: ServiceRegistry,
  emit?: HostEventEmitter,
): StaticRuntime {
  let currentPhase: StaticRuntimePhase = "idle";
  let staticPluginIds: ReadonlySet<string> = EMPTY_PLUGIN_IDS;
  let staticPluginList: readonly string[] = EMPTY_STRING_LIST;
  const trackedUnits: TrackedBootUnit[] = [];
  const disposableUnits: TrackedBootUnit[] = [];
  let activeOperation: ActiveOperationSnapshot | undefined;

  const clearState = (): void => {
    trackedUnits.length = 0;
    disposableUnits.length = 0;
    staticPluginIds = EMPTY_PLUGIN_IDS;
    staticPluginList = EMPTY_STRING_LIST;
    activeOperation = undefined;
    registry.clear();
  };

  const collectStaticUnits = (
    validatedPlugins: readonly ValidatedStaticPlugin[],
  ): readonly BootUnit[] => {
    const collector = createBootCollector();
    for (const vp of validatedPlugins) {
      activeOperation = { kind: "boot_collect", pluginId: vp.id };
      const scope = collector.createScope(vp.id);
      try {
        const result: unknown = vp.fn(scope.ctx);
        assertNotThenable(result, `Static plugin "${vp.id}" register()`, {
          pluginId: vp.id,
        });
      } finally {
        scope.revoke();
      }
    }
    activeOperation = undefined;
    return collector.finish();
  };

  const disposeTrackedUnits = async (
    units: readonly TrackedBootUnit[],
    reason: "rollback" | "shutdown",
  ): Promise<StaticDisposeFailure[]> => {
    const failures: StaticDisposeFailure[] = [];
    const prevActive = activeOperation;
    try {
      for (let i = units.length - 1; i >= 0; i--) {
        const tracked = units[i]!;
        tracked.status = "disposing";
        activeOperation =
          reason === "rollback"
            ? {
                kind: "boot_rollback",
                pluginId: tracked.unit.pluginId,
                unitLabel: tracked.unit.label,
              }
            : {
                kind: "static_dispose",
                pluginId: tracked.unit.pluginId,
                unitLabel: tracked.unit.label,
              };
        emit?.({
          type: "static:dispose:start",
          unit: tracked.descriptor,
          reason,
          hookCount: tracked.hooks.length,
        });
        const unitFailures = await runAsyncDisposeHooks(
          tracked.hooks,
          tracked.unit,
        );
        tracked.status = "disposed";
        activeOperation = prevActive;
        emit?.({
          type: "static:dispose:end",
          unit: tracked.descriptor,
          reason,
          failures: unitFailures,
        });
        if (unitFailures.length > 0) {
          failures.push(...unitFailures);
        }
      }
    } finally {
      activeOperation = prevActive;
    }
    return failures;
  };

  return {
    phase(): StaticRuntimePhase {
      return currentPhase;
    },

    hasPluginId(id: string): boolean {
      return staticPluginIds.has(id);
    },

    disposableUnitCount(): number {
      return disposableUnits.length;
    },

    inspect(): StaticRuntimeSnapshot {
      const bootUnits: BootUnitSnapshot[] = [];
      const services: ServiceSnapshot[] = [];
      for (const tracked of trackedUnits) {
        bootUnits.push(
          Object.freeze({
            ...tracked.descriptor,
            status: tracked.status,
            disposeHookCount: tracked.hooks.length,
          }),
        );
        if (tracked.unit.kind === "provide") {
          services.push(
            Object.freeze({
              serviceId: tracked.unit.serviceId,
              pluginId: tracked.unit.pluginId,
              bound: tracked.bound,
            }),
          );
        }
      }
      const frozenActive = freezeActiveOperation(activeOperation);
      return Object.freeze({
        staticPlugins: Object.freeze([...staticPluginList]),
        bootUnits: Object.freeze(bootUnits),
        services: Object.freeze(services),
        ...(frozenActive !== undefined
          ? { activeOperation: frozenActive }
          : {}),
      });
    },

    async boot(
      staticPlugins: readonly StaticPluginDefinition[],
    ): Promise<void> {
      if (currentPhase !== "idle") {
        throw new ZeroError(
          "INVALID_PHASE",
          `Cannot boot static runtime while phase is "${currentPhase}".`,
          {
            details: { operation: "staticRuntime.boot()", phase: currentPhase },
          },
        );
      }
      if (registry.phase() !== "writable") {
        throw new ZeroError(
          "INVALID_PHASE",
          `Cannot boot static runtime while service registry is "${registry.phase()}".`,
          {
            details: {
              operation: "staticRuntime.boot()",
              phase: registry.phase(),
            },
          },
        );
      }

      currentPhase = "booting";
      activeOperation = { kind: "boot_collect" };
      let executionStarted = false;

      try {
        const { validatedPlugins, pluginIds, pluginIdList } =
          validateStaticPlugins(staticPlugins);
        const planned = planStaticBoot(collectStaticUnits(validatedPlugins));

        staticPluginList = pluginIdList;
        for (const { unit, descriptor } of planned) {
          trackedUnits.push({
            unit,
            descriptor,
            status: "pending",
            bound: false,
            hooks: [],
          });
        }

        emit?.({
          type: "boot:plan",
          staticPlugins: staticPluginList,
          units: trackedUnits.map((t) => t.descriptor),
        });

        for (const tracked of trackedUnits) {
          const { unit, descriptor } = tracked;
          executionStarted = true;
          const deps = registry.snapshotDeps(unit.deps);
          const optDeps = registry.snapshotDeps(unit.optDeps);
          const scope = createBootUnitScope(unit, deps, optDeps);

          tracked.status = "running";
          tracked.hooks = scope.hooks;
          activeOperation = {
            kind: "boot_unit",
            pluginId: unit.pluginId,
            unitLabel: unit.label,
          };
          emit?.({
            type: "boot:unit:start",
            unit: descriptor,
          });

          let unitError: unknown;
          let unitFailed = false;
          try {
            let result: unknown;
            try {
              const rawResult: unknown =
                unit.kind === "provide"
                  ? unit.create(scope.ctx)
                  : unit.execute(scope.ctx);
              // Avoid yielding a microtask for synchronous callbacks so `scope.revoke()` runs immediately on return,
              // and read `.then` at most once for custom thenables to prevent getter TOCTOU drift.
              if (rawResult instanceof Promise) {
                result = await rawResult;
              } else {
                const thenFn = getThenMethod(rawResult);
                result =
                  thenFn !== undefined
                    ? await new Promise((resolve, reject) => {
                        thenFn.call(rawResult, resolve, reject);
                      })
                    : rawResult;
              }
            } finally {
              scope.revoke();
              if (scope.hooks.length > 0) {
                disposableUnits.push(tracked);
              }
            }

            if (unit.kind === "provide") {
              registry.bind({
                service: unit.service,
                serviceId: unit.serviceId,
                pluginId: unit.pluginId,
                value: result,
              });
              tracked.bound = true;
            }
          } catch (error) {
            unitFailed = true;
            unitError = error;
          }

          if (unitFailed) {
            tracked.status = "failed";
            activeOperation = undefined;
            emit?.({
              type: "boot:unit:end",
              unit: descriptor,
              ok: false,
              error: unitError,
              disposeHookCount: tracked.hooks.length,
            });
            throw unitError;
          }

          tracked.status = "ready";
          activeOperation = undefined;
          emit?.({
            type: "boot:unit:end",
            unit: descriptor,
            ok: true,
            disposeHookCount: tracked.hooks.length,
          });
        }

        staticPluginIds = pluginIds;
        registry.freeze();
        currentPhase = "active";
      } catch (primaryError) {
        const unitsToDispose = disposableUnits.splice(0);
        let disposeFailures: StaticDisposeFailure[] = [];
        try {
          if (executionStarted) {
            activeOperation = { kind: "boot_rollback" };
            emit?.({
              type: "boot:rollback:start",
              primaryError,
              unitCount: unitsToDispose.length,
            });
            if (unitsToDispose.length > 0) {
              disposeFailures = await disposeTrackedUnits(
                unitsToDispose,
                "rollback",
              );
            }
            activeOperation = undefined;
            emit?.({
              type: "boot:rollback:end",
              failures: disposeFailures,
            });
          }
        } finally {
          clearState();
          currentPhase = "disposed";
        }
        throw wrapRollbackError("boot()", primaryError, disposeFailures);
      }
    },

    async dispose(): Promise<readonly StaticDisposeFailure[]> {
      if (currentPhase === "disposed") {
        return [];
      }
      if (currentPhase === "idle") {
        clearState();
        currentPhase = "disposed";
        return [];
      }
      if (currentPhase !== "active") {
        throw new ZeroError(
          "INVALID_PHASE",
          `Cannot dispose static runtime while phase is "${currentPhase}".`,
          {
            details: {
              operation: "staticRuntime.dispose()",
              phase: currentPhase,
            },
          },
        );
      }

      currentPhase = "disposing";
      const unitsToDispose = disposableUnits.splice(0);
      try {
        return await disposeTrackedUnits(unitsToDispose, "shutdown");
      } finally {
        clearState();
        currentPhase = "disposed";
      }
    },
  };
}
