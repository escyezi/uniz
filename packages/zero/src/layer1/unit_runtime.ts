import type { LifecycleHook } from "../layer0/index.ts";
import {
  type UnitDisposeFailure,
  type StopFailure,
  ZeroError,
} from "./errors.ts";
import {
  freezeUnitIdentity,
  type HostEventEmitter,
  type UnitIdentity,
} from "./observer.ts";
import type { BootUnit } from "./planner.ts";
import type { ServiceRegistry } from "./registry.ts";
import {
  type AsyncDisposeHook,
  createBootUnitScope,
  runAsyncDisposeHooks,
  runAsyncStopHooks,
} from "./scope.ts";
import { getThenMethod } from "./validate.ts";

/** Monotonic internal lifecycle phase of `UnitRuntime`. */
type UnitRuntimePhase =
  | "idle"
  | "booting"
  | "failed"
  | "booted"
  | "starting"
  | "running"
  | "stopping"
  | "stopped"
  | "disposing"
  | "disposed";

/** Signal and abort attribution callbacks supplied to `UnitRuntime.start()`. */
export interface StartContext {
  /** Combined `AbortSignal` passed to every `onStart(signal)` hook. */
  readonly signal: AbortSignal;
  /** Returns `true` once startup has been aborted by `shutdown()` or an external signal. */
  readonly isAborted: () => boolean;
  /** Resolves the canonical failure object emitted on `start:unit:end` and returned on abort/throw. */
  readonly resolveError: (hookThrew: boolean, hookError: unknown) => unknown;
}

/** Structured outcome returned by `UnitRuntime.start()`. */
export type StartOutcome =
  { readonly ok: true } | { readonly ok: false; readonly error: unknown };

/** Executes one ordered plan. The Host owns registration, commit and rollback. */
export interface UnitRuntime {
  /** Returns the number of entered boot units currently holding registered `onStop` hooks. */
  stoppableUnitCount(): number;

  /** Returns the number of boot units currently holding registered `onDispose` hooks. */
  disposableUnitCount(): number;

  /** Retains cleanup hooks even when execution or binding fails. */
  execute(plan: readonly BootUnit[]): Promise<void>;
  /**
   * Runs registered `onStart` hooks in topological + unit FIFO order, recording entered units
   * with `onStop` hooks (including passive drain units without `onStart`).
   * Transfers ownership of `lifecycleEntries` at entry so `startHooks` are released upon exit.
   * Transitions `"booted" -> "starting" -> "running"` on both success and failure/abort, with
   * `enteredStopEntries` tracking the exact subset of entered units eligible for `stop()`.
   */
  start(context: StartContext): Promise<StartOutcome>;

  /**
   * Runs `onStop(signal)` for all entered units in strict reverse topological + unit LIFO order
   * (best-effort), returning all attributed failures in occurrence order without throwing.
   * Allowed in `"running"`; idempotent `[]` in `"stopped"` and `"disposed"`.
   */
  stop(
    signal: AbortSignal,
    reason: "rollback" | "shutdown",
  ): Promise<readonly StopFailure[]>;

  /** Releases unit hooks in reverse order after full or partial execution. */
  dispose(
    reason?: "rollback" | "shutdown",
  ): Promise<readonly UnitDisposeFailure[]>;
}

interface DisposeEntry {
  readonly target: UnitIdentity;
  readonly hooks: readonly AsyncDisposeHook[];
}

interface LifecycleEntry {
  readonly target: UnitIdentity;
  readonly startHooks: readonly LifecycleHook[];
  readonly stopHooks: readonly LifecycleHook[];
}

interface StopEntry {
  readonly target: UnitIdentity;
  readonly hooks: readonly LifecycleHook[];
}

/** Runs startup units without retaining the boot graph or plugin definitions. */
export function createUnitRuntime(
  registry: Pick<ServiceRegistry, "snapshotDeps" | "bind">,
  emit?: HostEventEmitter,
): UnitRuntime {
  let currentPhase: UnitRuntimePhase = "idle";
  const disposeEntries: DisposeEntry[] = [];
  const lifecycleEntries: LifecycleEntry[] = [];
  const enteredStopEntries: StopEntry[] = [];

  const clearState = (): void => {
    disposeEntries.length = 0;
    lifecycleEntries.length = 0;
    enteredStopEntries.length = 0;
  };

  const runDisposeEntries = async (
    entries: readonly DisposeEntry[],
    reason: "rollback" | "shutdown",
  ): Promise<UnitDisposeFailure[]> => {
    const failures: UnitDisposeFailure[] = [];
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!;
      emit?.({
        type: "dispose:unit:start",
        unit: entry.target,
        reason,
        hookCount: entry.hooks.length,
      });
      const unitFailures = await runAsyncDisposeHooks(
        entry.hooks,
        entry.target,
      );
      emit?.({
        type: "dispose:unit:end",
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
    stoppableUnitCount(): number {
      return enteredStopEntries.length;
    },

    disposableUnitCount(): number {
      return disposeEntries.length;
    },

    async execute(planned: readonly BootUnit[]): Promise<void> {
      if (currentPhase !== "idle")
        throw new ZeroError(
          "INVALID_PHASE",
          "Unit plan can only be executed once.",
          {
            details: {
              operation: "unitRuntime.execute()",
              phase: currentPhase,
            },
          },
        );
      currentPhase = "booting";
      try {
        for (const unit of planned) {
          const deps = registry.snapshotDeps(unit.deps);
          const optDeps = registry.snapshotDeps(unit.optDeps);
          const scope = createBootUnitScope(unit, deps, optDeps);
          let target: UnitIdentity | undefined = emit
            ? freezeUnitIdentity(unit)
            : undefined;
          const getTarget = (): UnitIdentity => {
            target ??= freezeUnitIdentity(unit);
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
              const run = unit.kind === "service" ? unit.create : unit.execute;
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

            if (unit.kind === "service") {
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

        currentPhase = "booted";
      } catch (error) {
        currentPhase = "failed";
        throw error;
      }
    },
    async start(context: StartContext): Promise<StartOutcome> {
      if (currentPhase !== "booted") {
        throw new ZeroError(
          "INVALID_PHASE",
          `Cannot start unit runtime while phase is "${currentPhase}".`,
          {
            details: {
              operation: "unitRuntime.start()",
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
            type: "start:unit:start",
            unit: entry.target,
            hookCount: startHooks.length,
          });

          let hookThrew = false;
          let hookError: unknown;
          let skippedHook = false;

          for (const hook of startHooks) {
            // Check before every hook (including index 0) so a cancellation triggered inside
            // the `start:unit:start` observer prevents even the first hook from running.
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
              type: "start:unit:end",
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
            type: "start:unit:end",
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
    ): Promise<readonly StopFailure[]> {
      if (currentPhase === "stopped" || currentPhase === "disposed") {
        return [];
      }
      if (currentPhase !== "running") {
        throw new ZeroError(
          "INVALID_PHASE",
          `Cannot stop unit runtime while phase is "${currentPhase}".`,
          {
            details: {
              operation: "unitRuntime.stop()",
              phase: currentPhase,
            },
          },
        );
      }

      currentPhase = "stopping";
      const entriesToStop = enteredStopEntries.splice(0);
      const failures: StopFailure[] = [];
      try {
        for (let i = entriesToStop.length - 1; i >= 0; i--) {
          const entry = entriesToStop[i]!;
          emit?.({
            type: "stop:unit:start",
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
            type: "stop:unit:end",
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
    ): Promise<readonly UnitDisposeFailure[]> {
      if (currentPhase === "disposed") {
        return [];
      }
      if (currentPhase === "idle") {
        clearState();
        currentPhase = "disposed";
        return [];
      }
      if (
        currentPhase !== "failed" &&
        currentPhase !== "booted" &&
        currentPhase !== "running" &&
        currentPhase !== "stopped"
      ) {
        throw new ZeroError(
          "INVALID_PHASE",
          `Cannot dispose unit runtime while phase is "${currentPhase}".`,
          {
            details: {
              operation: "unitRuntime.dispose()",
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
        return await runDisposeEntries(entriesToDispose, reason);
      } finally {
        clearState();
        currentPhase = "disposed";
      }
    },
  };
}
