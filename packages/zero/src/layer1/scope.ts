import type {
  BootContext,
  LifecycleHook,
  MountContext,
} from "../layer0/index.ts";
import {
  type MountFailure,
  type UnitDisposeFailure,
  type StopFailure,
  type UnitHookFailure,
  ZeroError,
  type ZeroErrorDetails,
} from "./errors.ts";
import type { UnitIdentity } from "./observer.ts";
import type { BootUnit } from "./planner.ts";
import type { ReadonlyServiceRegistry } from "./registry.ts";
import { assertHookFunction, assertNotThenable } from "./validate.ts";

/** Asynchronous or synchronous cleanup callback registered during boot. */
export type AsyncDisposeHook = () => void | Promise<void>;

/** Strictly synchronous cleanup callback registered during mount. */
export type SyncDisposeHook = () => void;

/** Shares the same post-callback guard across declaration and execution scopes. */
export function createRevocation(
  subject: string,
  details: ZeroErrorDetails<"CONTEXT_REVOKED">,
): {
  readonly assertActive: () => void;
  readonly revoke: () => void;
} {
  let active = true;
  return {
    assertActive() {
      if (!active) {
        throw new ZeroError("CONTEXT_REVOKED", `${subject} has been revoked.`, {
          details,
        });
      }
    },
    revoke() {
      active = false;
    },
  };
}

/** Creates a revocable `BootContext` with frozen `deps` / `optDeps` snapshots and unit-owned lifecycle/cleanup hooks. */
export function createBootUnitScope(
  { pluginId, label: unitLabel }: Pick<BootUnit, "pluginId" | "label">,
  deps: Readonly<Record<string, unknown>>,
  optDeps: Readonly<Record<string, unknown>>,
): {
  readonly ctx: BootContext<unknown, unknown>;
  readonly startHooks: readonly LifecycleHook[];
  readonly stopHooks: readonly LifecycleHook[];
  readonly hooks: readonly AsyncDisposeHook[];
  readonly revoke: () => void;
} {
  const { assertActive, revoke: revokeFlag } = createRevocation(
    `BootContext for ${unitLabel}`,
    {
      contextKind: "boot_unit",
      pluginId,
      unitLabel,
    },
  );
  // Keep hook arrays off the closures captured by `ctx` via nullable slots so a retained revoked
  // `BootContext` cannot pin `onStart`/`onStop`/`onDispose` closures after `revoke()`.
  const startHooks: LifecycleHook[] = [];
  const stopHooks: LifecycleHook[] = [];
  const disposeHooks: AsyncDisposeHook[] = [];
  let startHooksSlot: LifecycleHook[] | null = startHooks;
  let stopHooksSlot: LifecycleHook[] | null = stopHooks;
  let disposeHooksSlot: AsyncDisposeHook[] | null = disposeHooks;

  const revoke = (): void => {
    revokeFlag();
    startHooksSlot = null;
    stopHooksSlot = null;
    disposeHooksSlot = null;
  };

  const ctx: BootContext<unknown, unknown> = Object.freeze({
    id: pluginId,
    deps,
    optDeps,
    onStart(hook: LifecycleHook) {
      assertActive();
      assertHookFunction(hook, unitLabel, "onStart");
      startHooksSlot!.push(hook);
    },
    onStop(hook: LifecycleHook) {
      assertActive();
      assertHookFunction(hook, unitLabel, "onStop");
      stopHooksSlot!.push(hook);
    },
    onDispose(hook: AsyncDisposeHook) {
      assertActive();
      assertHookFunction(hook, unitLabel, "onDispose");
      disposeHooksSlot!.push(hook);
    },
  });

  return { ctx, startHooks, stopHooks, hooks: disposeHooks, revoke };
}

/** Creates a revocable `MountContext` backed by a frozen `ReadonlyServiceRegistry` for one extension. */
export function createMountScope(
  pluginId: string,
  registry: ReadonlyServiceRegistry,
  hooks: SyncDisposeHook[] = [],
): {
  readonly ctx: MountContext;
  readonly hooks: readonly SyncDisposeHook[];
  readonly revoke: () => void;
} {
  const { assertActive, revoke: revokeFlag } = createRevocation(
    `MountContext for extension "${pluginId}"`,
    { contextKind: "mount", pluginId },
  );
  // Keep registry and hook stack off `ctx` closures via nullable slots so a retained revoked
  // `MountContext` cannot pin its own plugin's `onDispose` hooks or the registry after unmount/shutdown.
  let registrySlot: ReadonlyServiceRegistry | null = registry;
  let hooksSlot: SyncDisposeHook[] | null = hooks;

  const revoke = (): void => {
    revokeFlag();
    registrySlot = null;
    hooksSlot = null;
  };

  const ctx: MountContext = Object.freeze({
    id: pluginId,

    use<T>(service: unknown): T {
      assertActive();
      return registrySlot!.getRequired<T>(
        service,
        `Extension "${pluginId}" ctx.use()`,
      );
    },

    tryUse<T>(service: unknown): T | undefined {
      assertActive();
      return registrySlot!.getOptional<T>(
        service,
        `Extension "${pluginId}" ctx.tryUse()`,
      );
    },

    onDispose(hook: SyncDisposeHook) {
      assertActive();
      assertHookFunction(hook, `Extension "${pluginId}"`);
      hooksSlot!.push(hook);
    },
  });

  return { ctx, hooks, revoke };
}

/** Runs synchronous cleanup hooks in LIFO order, returning attributed failures (including rejected thenables). */
export function runSyncDisposeHooks(
  hooks: readonly SyncDisposeHook[],
  pluginId: string,
): MountFailure[] {
  const failures: MountFailure[] = [];
  for (let i = hooks.length - 1; i >= 0; i--) {
    try {
      const hook = hooks[i]!;
      const result: unknown = hook();
      assertNotThenable(result, `Extension "${pluginId}" onDispose()`, {
        pluginId,
        hookIndex: i,
      });
    } catch (error) {
      failures.push(
        Object.freeze({
          stage: "unmount" as const,
          pluginId,
          hookIndex: i,
          error,
        }),
      );
    }
  }
  return failures;
}

async function runAsyncUnitHooks<TStage extends "stop" | "dispose", THook>(
  stage: TStage,
  hooks: readonly THook[],
  unit: UnitIdentity,
  invoke: (hook: THook) => void | Promise<void>,
): Promise<UnitHookFailure<TStage>[]> {
  const failures: UnitHookFailure<TStage>[] = [];
  for (let i = hooks.length - 1; i >= 0; i--) {
    try {
      await invoke(hooks[i]!);
    } catch (error) {
      failures.push(
        Object.freeze(
          unit.kind === "service"
            ? {
                stage,
                pluginId: unit.pluginId,
                unitKind: "service" as const,
                serviceId: unit.serviceId,
                unitLabel: unit.label,
                hookIndex: i,
                error,
              }
            : {
                stage,
                pluginId: unit.pluginId,
                unitKind: "task" as const,
                taskName: unit.taskName,
                unitLabel: unit.label,
                hookIndex: i,
                error,
              },
        ),
      );
    }
  }
  return failures;
}

/** Runs `onStop` hooks sequentially in LIFO order, returning attributed failures without aborting teardown. */
export function runAsyncStopHooks(
  hooks: readonly LifecycleHook[],
  unit: UnitIdentity,
  signal: AbortSignal,
): Promise<StopFailure[]> {
  return runAsyncUnitHooks("stop", hooks, unit, (hook) => hook(signal));
}

/** Runs unit cleanup hooks sequentially in LIFO order, returning attributed failures without aborting teardown. */
export function runAsyncDisposeHooks(
  hooks: readonly AsyncDisposeHook[],
  unit: UnitIdentity,
): Promise<UnitDisposeFailure[]> {
  return runAsyncUnitHooks("dispose", hooks, unit, (hook) => hook());
}
