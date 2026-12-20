import type { LifecycleHook, StaticPluginDefinition } from "../layer0/index.ts";
import {
  type StaticDisposeFailure,
  type StaticStopFailure,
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
  runAsyncStopHooks,
} from "./scope.ts";
import {
  assertArray,
  assertNotThenable,
  getThenMethod,
  type ValidatedPlugin,
  validateStaticPlugin,
} from "./validate.ts";

/** Monotonic internal lifecycle phase of `StaticRuntime`. */
export type StaticRuntimePhase =
  | "idle"
  | "booting"
  | "booted"
  | "starting"
  | "running"
  | "stopping"
  | "stopped"
  | "disposing"
  | "disposed";

/** Signal and abort attribution callbacks supplied to `StaticRuntime.start()`. */
export interface StaticStartContext {
  /** Combined `AbortSignal` passed to every `onStart(signal)` hook. */
  readonly signal: AbortSignal;
  /** Returns `true` once startup has been aborted by `shutdown()` or an external signal. */
  readonly isAborted: () => boolean;
  /** Resolves the canonical failure object emitted on `static:start:end` and returned on abort/throw. */
  readonly resolveError: (hookThrew: boolean, hookError: unknown) => unknown;
}

/** Structured outcome returned by `StaticRuntime.start()`. */
export type StaticStartOutcome =
  { readonly ok: true } | { readonly ok: false; readonly error: unknown };

/**
 * Manages the static plugin lifecycle: validation, synchronous registration collection,
 * zero-side-effect topological planning, sequential sync/async unit execution, binding freeze,
 * failure rollback, topological `onStart` activation, reverse-topological `onStop` draining,
 * and reverse-topological async `onDispose` cleanup.
 */
export interface StaticRuntime {
  /** Returns the current static runtime lifecycle phase. */
  phase(): StaticRuntimePhase;

  /** Reports whether `id` is currently reserved by an active static plugin. */
  hasPluginId(id: string): boolean;

  /** Returns a frozen list of committed static plugin ids in registration order. */
  pluginIds(): readonly string[];

  /** Returns the number of entered static boot units currently holding registered `onStop` hooks. */
  stoppableUnitCount(): number;

  /** Returns the number of static boot units currently holding registered `onDispose` hooks. */
  disposableUnitCount(): number;

  /**
   * Boots static plugins in deterministic topological order and freezes `registry`.
   * Rolls back all started units in strict reverse topological + LIFO order and transitions to
   * `"disposed"` on any failure; transitions to `"booted"` on success.
   */
  boot(staticPlugins: readonly StaticPluginDefinition[]): Promise<void>;

  /**
   * Runs registered `onStart` hooks in topological + unit FIFO order, recording entered units
   * with `onStop` hooks (including passive drain units without `onStart`).
   * Transfers ownership of `lifecycleEntries` at entry so `startHooks` are released upon exit.
   * Transitions `"booted" -> "starting" -> "running"` on both success and failure/abort, with
   * `enteredStopEntries` tracking the exact subset of entered units eligible for `stop()`.
   */
  start(context: StaticStartContext): Promise<StaticStartOutcome>;

  /**
   * Runs `onStop(signal)` for all entered units in strict reverse topological + unit LIFO order
   * (best-effort), returning all attributed failures in occurrence order without throwing.
   * Allowed in `"running"`; idempotent `[]` in `"stopped"` and `"disposed"`.
   */
  stop(
    signal: AbortSignal,
    reason: "rollback" | "shutdown",
  ): Promise<readonly StaticStopFailure[]>;

  /**
   * Disposes all static unit cleanup stacks in reverse topological + LIFO order, clears the
   * binding registry, unused lifecycle hooks, and reserved plugin ids, and transitions to `"disposed"`.
   * - In `"idle"`, clears synchronously without awaiting and resolves `[]`;
   * - In `"disposed"`, resolves `[]` idempotently;
   * - In `"booted"`, `"running"`, or `"stopped"`, returns all attributed dispose failures
   *   in occurrence order without throwing (best-effort);
   * - In in-progress phases (`"booting"`, `"starting"`, `"stopping"`, `"disposing"`), rejects with `INVALID_PHASE`.
   */
  dispose(
    reason?: "rollback" | "shutdown",
  ): Promise<readonly StaticDisposeFailure[]>;
}

type ValidatedStaticPlugin = ValidatedPlugin<
  StaticPluginDefinition,
  StaticPluginDefinition["register"]
>;

interface StaticDisposeEntry {
  readonly target: StaticUnitIdentity;
  readonly hooks: readonly AsyncDisposeHook[];
}

interface StaticLifecycleEntry {
  readonly target: StaticUnitIdentity;
  readonly startHooks: readonly LifecycleHook[];
  readonly stopHooks: readonly LifecycleHook[];
}

interface StaticStopEntry {
  readonly target: StaticUnitIdentity;
  readonly hooks: readonly LifecycleHook[];
}

const EMPTY_PLUGIN_IDS: ReadonlySet<string> = new Set();
const EMPTY_STRING_LIST: readonly string[] = Object.freeze([]);

function validateStaticPlugins(list: readonly StaticPluginDefinition[]): {
  readonly validatedPlugins: readonly ValidatedStaticPlugin[];
  readonly pluginIds: ReadonlySet<string>;
} {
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
  const lifecycleEntries: StaticLifecycleEntry[] = [];
  const enteredStopEntries: StaticStopEntry[] = [];

  const clearState = (): void => {
    disposeEntries.length = 0;
    lifecycleEntries.length = 0;
    enteredStopEntries.length = 0;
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
        // Call plugin callbacks as plain functions so `this` never exposes runtime records.
        const register = vp.fn;
        const result: unknown = register(scope.ctx);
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

    stoppableUnitCount(): number {
      return enteredStopEntries.length;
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
        let snapshot: readonly StaticPluginDefinition[] | undefined;
        let snapshotError: unknown;
        let hasSnapshotError = false;
        try {
          snapshot = assertArray<StaticPluginDefinition>(
            staticPlugins,
            "boot(staticPlugins)",
          );
        } catch (error) {
          hasSnapshotError = true;
          snapshotError = error;
        }
        emit?.({
          type: "boot:start",
          pluginCount: snapshot?.length ?? 0,
        });
        if (hasSnapshotError) {
          throw snapshotError;
        }

        const { validatedPlugins, pluginIds } = validateStaticPlugins(
          snapshot!,
        );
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
          let target: StaticUnitIdentity | undefined = emit
            ? freezeStaticUnitIdentity(unit)
            : undefined;
          const getTarget = (): StaticUnitIdentity => {
            target ??= freezeStaticUnitIdentity(unit);
            return target;
          };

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
              const run = unit.kind === "provide" ? unit.create : unit.execute;
              const rawResult: unknown = run(scope.ctx);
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
                  target: getTarget(),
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
                startHookCount: scope.startHooks.length,
                stopHookCount: scope.stopHooks.length,
                disposeHookCount: scope.hooks.length,
              });
            }
            throw unitError;
          }

          if (scope.startHooks.length > 0 || scope.stopHooks.length > 0) {
            lifecycleEntries.push({
              target: getTarget(),
              startHooks: scope.startHooks,
              stopHooks: scope.stopHooks,
            });
          }

          if (emit) {
            emit({
              type: "boot:unit:end",
              unit: target!,
              ok: true,
              startHookCount: scope.startHooks.length,
              stopHookCount: scope.stopHooks.length,
              disposeHookCount: scope.hooks.length,
            });
          }
        }

        staticPluginIds = pluginIds;
        registry.freeze();
        currentPhase = "booted";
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

    async start(context: StaticStartContext): Promise<StaticStartOutcome> {
      if (currentPhase !== "booted") {
        throw new ZeroError(
          "INVALID_PHASE",
          `Cannot start static runtime while phase is "${currentPhase}".`,
          {
            details: {
              operation: "staticRuntime.start()",
              phase: currentPhase,
            },
          },
        );
      }

      currentPhase = "starting";
      // Transfer ownership immediately so all startHooks and unentered stopHooks drop out of scope on exit.
      const entries = lifecycleEntries.splice(0);
      try {
        if (emit) {
          let startUnitCount = 0;
          for (const entry of entries) {
            if (entry.startHooks.length > 0) {
              startUnitCount += 1;
            }
          }
          emit({
            type: "start:start",
            unitCount: startUnitCount,
          });
        }

        for (const entry of entries) {
          if (context.isAborted()) {
            return {
              ok: false,
              error: context.resolveError(false, undefined),
            };
          }

          // Record entered units before running any startHook so passive drain units (stop-only)
          // and partially started units always run onStop in reverse topological order.
          if (entry.stopHooks.length > 0) {
            enteredStopEntries.push({
              target: entry.target,
              hooks: entry.stopHooks,
            });
          }

          const startHooks = entry.startHooks;
          if (startHooks.length === 0) {
            continue;
          }

          emit?.({
            type: "static:start:start",
            unit: entry.target,
            hookCount: startHooks.length,
          });

          let hookThrew = false;
          let hookError: unknown;
          let skippedHook = false;

          for (const hook of startHooks) {
            // Check before every hook (including index 0) so a cancellation triggered inside
            // the `static:start:start` observer prevents even the first hook from running.
            if (context.isAborted()) {
              skippedHook = true;
              break;
            }
            try {
              await hook(context.signal);
            } catch (error) {
              hookThrew = true;
              hookError = error;
              break;
            }
          }

          if (hookThrew || skippedHook) {
            const resolvedError = context.resolveError(hookThrew, hookError);
            emit?.({
              type: "static:start:end",
              unit: entry.target,
              ok: false,
              error: resolvedError,
            });
            return {
              ok: false,
              error: resolvedError,
            };
          }

          emit?.({
            type: "static:start:end",
            unit: entry.target,
            ok: true,
          });
        }

        if (context.isAborted()) {
          return {
            ok: false,
            error: context.resolveError(false, undefined),
          };
        }

        return { ok: true };
      } finally {
        currentPhase = "running";
      }
    },

    async stop(
      signal: AbortSignal,
      reason: "rollback" | "shutdown",
    ): Promise<readonly StaticStopFailure[]> {
      if (currentPhase === "stopped" || currentPhase === "disposed") {
        return [];
      }
      if (currentPhase !== "running") {
        throw new ZeroError(
          "INVALID_PHASE",
          `Cannot stop static runtime while phase is "${currentPhase}".`,
          {
            details: {
              operation: "staticRuntime.stop()",
              phase: currentPhase,
            },
          },
        );
      }

      currentPhase = "stopping";
      const entriesToStop = enteredStopEntries.splice(0);
      const failures: StaticStopFailure[] = [];
      try {
        for (let i = entriesToStop.length - 1; i >= 0; i--) {
          const entry = entriesToStop[i]!;
          emit?.({
            type: "static:stop:start",
            unit: entry.target,
            reason,
            hookCount: entry.hooks.length,
          });
          const unitFailures = await runAsyncStopHooks(
            entry.hooks,
            entry.target,
            signal,
          );
          emit?.({
            type: "static:stop:end",
            unit: entry.target,
            reason,
            failures: unitFailures,
          });
          if (unitFailures.length > 0) {
            failures.push(...unitFailures);
          }
        }
        return failures;
      } finally {
        currentPhase = "stopped";
      }
    },

    async dispose(
      reason: "rollback" | "shutdown" = "shutdown",
    ): Promise<readonly StaticDisposeFailure[]> {
      if (currentPhase === "disposed") {
        return [];
      }
      if (currentPhase === "idle") {
        clearState();
        currentPhase = "disposed";
        return [];
      }
      if (
        currentPhase !== "booted" &&
        currentPhase !== "running" &&
        currentPhase !== "stopped"
      ) {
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
      lifecycleEntries.length = 0;
      enteredStopEntries.length = 0;
      const entriesToDispose = disposeEntries.splice(0);
      try {
        return await runStaticDisposeEntries(entriesToDispose, reason);
      } finally {
        clearState();
        currentPhase = "disposed";
      }
    },
  };
}
