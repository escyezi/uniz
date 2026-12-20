import type {
  AnyServiceDefinition,
  BootContext,
  BootRegisterContext,
  LifecycleHook,
  MountContext,
} from "../layer0/index.ts";
import {
  createDuplicateServiceError,
  type DynamicDisposeFailure,
  type StaticDisposeFailure,
  type StaticStopFailure,
  type StaticUnitHookFailure,
  ZeroError,
  type ZeroErrorDetails,
} from "./errors.ts";
import type { StaticUnitIdentity } from "./observer.ts";
import type { BootUnit, ProvideUnit, RunUnit } from "./planner.ts";
import type { ReadonlyServiceRegistry } from "./registry.ts";
import {
  assertHookFunction,
  assertNotThenable,
  assertValidId,
  validateService,
  validateSpec,
} from "./validate.ts";

/** Asynchronous or synchronous cleanup callback registered during static boot. */
export type AsyncDisposeHook = () => void | Promise<void>;

/** Strictly synchronous cleanup callback registered during dynamic mount. */
export type SyncDisposeHook = () => void;

/** Lifecycle phase of a `BootCollector`. */
export type BootCollectorPhase = "collecting" | "sealed";

/**
 * Self-contained collector for synchronous static plugin `register(boot)` declarations.
 * Enforces immediate service ref/id uniqueness inside `boot.provide()` and per-plugin
 * task name uniqueness inside `boot.run()`, and seals once finished.
 */
export interface BootCollector {
  /** Returns whether the collector is still accepting registrations or has been sealed. */
  phase(): BootCollectorPhase;

  /**
   * Creates a revocable `BootRegisterContext` bound to this collector for one static plugin.
   *
   * @throws {ZeroError} With `INVALID_PHASE` if the collector has already been sealed.
   */
  createScope(pluginId: string): {
    readonly ctx: BootRegisterContext;
    readonly revoke: () => void;
  };

  /**
   * Seals the collector against further registrations and returns the frozen list of collected boot units.
   *
   * @throws {ZeroError} With `INVALID_PHASE` if called more than once.
   */
  finish(): readonly BootUnit[];
}

function createRevocation(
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

interface BootCollectorState {
  readonly collectedUnits: BootUnit[];
  readonly providerByRef: Map<AnyServiceDefinition, string>;
  readonly providerById: Map<string, string>;
  readonly assertCollecting: (action: string, operation: string) => void;
}

/**
 * Top-level helper so `BootRegisterContext` closures never inherit `createBootCollector()`'s
 * lexical environment; clearing `stateSlot` on revoke completely severs references to collected units.
 */
function createBootRegisterScope(
  pluginId: string,
  initialState: BootCollectorState,
): {
  readonly ctx: BootRegisterContext;
  readonly revoke: () => void;
} {
  const { assertActive, revoke: revokeFlag } = createRevocation(
    `BootRegisterContext for plugin "${pluginId}"`,
    { contextKind: "boot_register", pluginId },
  );
  let stateSlot: BootCollectorState | null = initialState;
  let seenRunNamesSlot: Set<string> | null = new Set<string>();

  const revoke = (): void => {
    revokeFlag();
    stateSlot = null;
    seenRunNamesSlot = null;
  };

  const ctx: BootRegisterContext = Object.freeze({
    id: pluginId,

    provide(service: unknown, spec: unknown) {
      assertActive();
      const state = stateSlot!;
      state.assertCollecting(
        `call boot.provide() for plugin "${pluginId}"`,
        "boot.provide()",
      );

      const validatedService = validateService(
        service,
        `plugin "${pluginId}" boot.provide`,
      );
      const label = `service "${validatedService.id}" (plugin "${pluginId}")`;
      const validatedSpec = validateSpec<ProvideUnit["create"]>(
        spec,
        "create",
        "provide",
        label,
      );

      const existingRefPluginId = state.providerByRef.get(validatedService.ref);
      if (existingRefPluginId !== undefined) {
        throw createDuplicateServiceError({
          serviceId: validatedService.id,
          pluginId,
          existingPluginId: existingRefPluginId,
          sameReference: true,
          verb: "provided",
        });
      }
      const existingIdPluginId = state.providerById.get(validatedService.id);
      if (existingIdPluginId !== undefined) {
        throw createDuplicateServiceError({
          serviceId: validatedService.id,
          pluginId,
          existingPluginId: existingIdPluginId,
          sameReference: false,
          verb: "provided",
        });
      }

      const unit: ProvideUnit = {
        kind: "provide",
        pluginId,
        service: validatedService.ref,
        serviceId: validatedService.id,
        label,
        deps: validatedSpec.deps,
        optDeps: validatedSpec.optDeps,
        create: validatedSpec.fn,
      };
      state.providerByRef.set(validatedService.ref, pluginId);
      state.providerById.set(validatedService.id, pluginId);
      state.collectedUnits.push(unit);
    },

    run(name: unknown, spec: unknown) {
      assertActive();
      const state = stateSlot!;
      const seenRunNames = seenRunNamesSlot!;
      state.assertCollecting(
        `call boot.run() for plugin "${pluginId}"`,
        "boot.run()",
      );

      const runName = assertValidId(
        name,
        `plugin "${pluginId}" boot.run`,
        "name",
      );
      const label = `boot.run "${runName}" (plugin "${pluginId}")`;
      const validatedSpec = validateSpec<RunUnit["execute"]>(
        spec,
        "execute",
        "run",
        label,
      );
      if (seenRunNames.has(runName)) {
        throw new ZeroError(
          "DUPLICATE_RUN",
          `Boot run "${runName}" is already registered in plugin "${pluginId}".`,
          { details: { runName, pluginId } },
        );
      }
      seenRunNames.add(runName);
      state.collectedUnits.push({
        kind: "run",
        pluginId,
        runName,
        label,
        deps: validatedSpec.deps,
        optDeps: validatedSpec.optDeps,
        execute: validatedSpec.fn,
      });
    },
  });

  return { ctx, revoke };
}

/** Creates an isolated `BootCollector` for one static boot registration pass. */
export function createBootCollector(): BootCollector {
  let currentPhase: BootCollectorPhase = "collecting";
  const collectedUnits: BootUnit[] = [];
  const providerByRef = new Map<AnyServiceDefinition, string>();
  const providerById = new Map<string, string>();

  const assertCollecting = (action: string, operation: string): void => {
    if (currentPhase !== "collecting") {
      throw new ZeroError(
        "INVALID_PHASE",
        `Cannot ${action} after boot registration collection has been sealed.`,
        { details: { operation, phase: currentPhase } },
      );
    }
  };

  const collectorState: BootCollectorState = {
    collectedUnits,
    providerByRef,
    providerById,
    assertCollecting,
  };

  return {
    phase(): BootCollectorPhase {
      return currentPhase;
    },

    createScope(pluginId: string): {
      readonly ctx: BootRegisterContext;
      readonly revoke: () => void;
    } {
      assertCollecting(
        `open BootRegisterContext for plugin "${pluginId}"`,
        "collector.createScope()",
      );
      return createBootRegisterScope(pluginId, collectorState);
    },

    finish(): readonly BootUnit[] {
      assertCollecting("finish boot collection", "collector.finish()");
      currentPhase = "sealed";
      const units = Object.freeze([...collectedUnits]);
      collectedUnits.length = 0;
      providerByRef.clear();
      providerById.clear();
      return units;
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

/** Creates a revocable `MountContext` backed by a frozen `ReadonlyServiceRegistry` for one dynamic plugin. */
export function createMountScope(
  pluginId: string,
  registry: ReadonlyServiceRegistry,
): {
  readonly ctx: MountContext;
  readonly hooks: readonly SyncDisposeHook[];
  readonly revoke: () => void;
} {
  const { assertActive, revoke: revokeFlag } = createRevocation(
    `MountContext for dynamic plugin "${pluginId}"`,
    { contextKind: "mount", pluginId },
  );
  // Keep registry and hook stack off `ctx` closures via nullable slots so a retained revoked
  // `MountContext` cannot pin its own plugin's `onDispose` hooks or the registry after unmount/shutdown.
  let registrySlot: ReadonlyServiceRegistry | null = registry;
  const hooks: SyncDisposeHook[] = [];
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
        `Dynamic plugin "${pluginId}" ctx.use()`,
      );
    },

    tryUse<T>(service: unknown): T | undefined {
      assertActive();
      return registrySlot!.getOptional<T>(
        service,
        `Dynamic plugin "${pluginId}" ctx.tryUse()`,
      );
    },

    onDispose(hook: SyncDisposeHook) {
      assertActive();
      assertHookFunction(hook, `Dynamic plugin "${pluginId}"`);
      hooksSlot!.push(hook);
    },
  });

  return { ctx, hooks, revoke };
}

/** Runs synchronous cleanup hooks in LIFO order, returning attributed failures (including rejected thenables). */
export function runSyncDisposeHooks(
  hooks: readonly SyncDisposeHook[],
  pluginId: string,
): DynamicDisposeFailure[] {
  const failures: DynamicDisposeFailure[] = [];
  for (let i = hooks.length - 1; i >= 0; i--) {
    try {
      const hook = hooks[i]!;
      const result: unknown = hook();
      assertNotThenable(result, `Dynamic plugin "${pluginId}" onDispose()`, {
        pluginId,
        hookIndex: i,
      });
    } catch (error) {
      failures.push(
        Object.freeze({
          stage: "dynamic" as const,
          pluginId,
          hookIndex: i,
          error,
        }),
      );
    }
  }
  return failures;
}

async function runAsyncUnitHooks<TStage extends "stop" | "static", THook>(
  stage: TStage,
  hooks: readonly THook[],
  unit: StaticUnitIdentity,
  invoke: (hook: THook) => void | Promise<void>,
): Promise<StaticUnitHookFailure<TStage>[]> {
  const failures: StaticUnitHookFailure<TStage>[] = [];
  for (let i = hooks.length - 1; i >= 0; i--) {
    try {
      await invoke(hooks[i]!);
    } catch (error) {
      failures.push(
        Object.freeze(
          unit.kind === "provide"
            ? {
                stage,
                pluginId: unit.pluginId,
                unitKind: "provide" as const,
                serviceId: unit.serviceId,
                unitLabel: unit.label,
                hookIndex: i,
                error,
              }
            : {
                stage,
                pluginId: unit.pluginId,
                unitKind: "run" as const,
                runName: unit.runName,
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

/** Runs static `onStop` hooks sequentially in LIFO order, returning attributed failures without aborting teardown. */
export function runAsyncStopHooks(
  hooks: readonly LifecycleHook[],
  unit: StaticUnitIdentity,
  signal: AbortSignal,
): Promise<StaticStopFailure[]> {
  return runAsyncUnitHooks("stop", hooks, unit, (hook) => hook(signal));
}

/** Runs static cleanup hooks sequentially in LIFO order, returning attributed failures without aborting teardown. */
export function runAsyncDisposeHooks(
  hooks: readonly AsyncDisposeHook[],
  unit: StaticUnitIdentity,
): Promise<StaticDisposeFailure[]> {
  return runAsyncUnitHooks("static", hooks, unit, (hook) => hook());
}
