import type { StaticPluginDefinition } from "../layer0/index.ts";
import {
  type StaticDisposeFailure,
  wrapRollbackError,
  ZeroError,
} from "./errors.ts";
import {
  buildBootPlanDescriptors,
  freezeStaticUnitIdentity,
  type HostEventEmitter,
  type StaticUnitIdentity,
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

  /** Returns a frozen list of committed static plugin ids in registration order. */
  pluginIds(): readonly string[];

  /** Returns the number of static boot units currently holding registered `onDispose` hooks. */
  disposableUnitCount(): number;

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

interface StaticDisposeEntry {
  readonly target: StaticUnitIdentity;
  readonly hooks: readonly AsyncDisposeHook[];
}

const EMPTY_PLUGIN_IDS: ReadonlySet<string> = new Set();
const EMPTY_STRING_LIST: readonly string[] = Object.freeze([]);

function validateStaticPlugins(
  staticPlugins: readonly StaticPluginDefinition[],
): {
  readonly validatedPlugins: readonly ValidatedStaticPlugin[];
  readonly pluginIds: ReadonlySet<string>;
} {
  const list = assertArray<StaticPluginDefinition>(
    staticPlugins,
    "boot(staticPlugins)",
  );

  const validatedPlugins: ValidatedStaticPlugin[] = [];
  const seenPluginRefs = new Set<StaticPluginDefinition>();
  const seenPluginIds = new Set<string>();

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
    validatedPlugins.push(vp);
  }

  return {
    validatedPlugins,
    pluginIds: seenPluginIds,
  };
}

/** Creates an isolated `StaticRuntime` writing into and freezing the supplied `ServiceRegistry`. */
export function createStaticRuntime(
  registry: ServiceRegistry,
  emit?: HostEventEmitter,
): StaticRuntime {
  let currentPhase: StaticRuntimePhase = "idle";
  let staticPluginIds: ReadonlySet<string> = EMPTY_PLUGIN_IDS;
  const disposeEntries: StaticDisposeEntry[] = [];

  const clearState = (): void => {
    disposeEntries.length = 0;
    staticPluginIds = EMPTY_PLUGIN_IDS;
    registry.clear();
  };

  const collectStaticUnits = (
    validatedPlugins: readonly ValidatedStaticPlugin[],
  ): readonly BootUnit[] => {
    const collector = createBootCollector();
    for (const vp of validatedPlugins) {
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
    return collector.finish();
  };

  const runStaticDisposeEntries = async (
    entries: readonly StaticDisposeEntry[],
    reason: "rollback" | "shutdown",
  ): Promise<StaticDisposeFailure[]> => {
    const failures: StaticDisposeFailure[] = [];
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!;
      emit?.({
        type: "static:dispose:start",
        unit: entry.target,
        reason,
        hookCount: entry.hooks.length,
      });
      const unitFailures = await runAsyncDisposeHooks(
        entry.hooks,
        entry.target,
      );
      emit?.({
        type: "static:dispose:end",
        unit: entry.target,
        reason,
        failures: unitFailures,
      });
      if (unitFailures.length > 0) {
        failures.push(...unitFailures);
      }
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

    pluginIds(): readonly string[] {
      return staticPluginIds.size === 0
        ? EMPTY_STRING_LIST
        : Object.freeze([...staticPluginIds]);
    },

    disposableUnitCount(): number {
      return disposeEntries.length;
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
      let executionStarted = false;

      try {
        const { validatedPlugins, pluginIds } =
          validateStaticPlugins(staticPlugins);
        const planned = planStaticBoot(collectStaticUnits(validatedPlugins));

        if (emit) {
          emit({
            type: "boot:plan",
            staticPlugins: [...pluginIds],
            units: buildBootPlanDescriptors(planned),
          });
        }

        for (const unit of planned) {
          executionStarted = true;
          const deps = registry.snapshotDeps(unit.deps);
          const optDeps = registry.snapshotDeps(unit.optDeps);
          const scope = createBootUnitScope(unit, deps, optDeps);
          const target = emit ? freezeStaticUnitIdentity(unit) : undefined;

          if (emit) {
            emit({
              type: "boot:unit:start",
              unit: target!,
            });
          }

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
                disposeEntries.push({
                  target: target ?? freezeStaticUnitIdentity(unit),
                  hooks: scope.hooks,
                });
              }
            }

            if (unit.kind === "provide") {
              registry.bind({
                service: unit.service,
                serviceId: unit.serviceId,
                pluginId: unit.pluginId,
                value: result,
              });
            }
          } catch (error) {
            unitFailed = true;
            unitError = error;
          }

          if (unitFailed) {
            if (emit) {
              emit({
                type: "boot:unit:end",
                unit: target!,
                ok: false,
                error: unitError,
                disposeHookCount: scope.hooks.length,
              });
            }
            throw unitError;
          }

          if (emit) {
            emit({
              type: "boot:unit:end",
              unit: target!,
              ok: true,
              disposeHookCount: scope.hooks.length,
            });
          }
        }

        staticPluginIds = pluginIds;
        registry.freeze();
        currentPhase = "active";
      } catch (primaryError) {
        const entriesToDispose = disposeEntries.splice(0);
        let disposeFailures: StaticDisposeFailure[] = [];
        try {
          if (executionStarted) {
            emit?.({
              type: "boot:rollback:start",
              primaryError,
              unitCount: entriesToDispose.length,
            });
            if (entriesToDispose.length > 0) {
              disposeFailures = await runStaticDisposeEntries(
                entriesToDispose,
                "rollback",
              );
            }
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
      const entriesToDispose = disposeEntries.splice(0);
      try {
        return await runStaticDisposeEntries(entriesToDispose, "shutdown");
      } finally {
        clearState();
        currentPhase = "disposed";
      }
    },
  };
}
