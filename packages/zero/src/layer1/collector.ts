import type {
  AnyServiceDefinition,
  MountContext,
  Registrar,
} from "../layer0/index.ts";
import { createDuplicateServiceError, ZeroError } from "./errors.ts";
import type { HostEventEmitter } from "./observer.ts";
import type { BootUnit, ServiceUnit, TaskUnit } from "./planner.ts";
import { createRevocation } from "./scope.ts";
import {
  assertHookFunction,
  assertNotThenable,
  assertValidId,
  type PluginDefinition,
  type ValidatedPlugin,
  validateService,
  validateSpec,
} from "./validate.ts";

export type ExtHook = (ctx: MountContext) => void;
export interface CollectedPlugin {
  readonly ref: PluginDefinition;
  readonly pluginId: string;
  readonly units: readonly BootUnit[];
  readonly extensions: readonly ExtHook[];
}

interface Collection {
  readonly units: BootUnit[];
  readonly extensions: ExtHook[];
  readonly taskNames: Set<string>;
  readonly providerByRef: Map<AnyServiceDefinition, string>;
  readonly providerById: Map<string, string>;
}

/**
 * Top-level helper so `Registrar` closures never inherit `collectPlugins()`'s
 * lexical environment; clearing `stateSlot` on revoke completely severs references to collected units.
 */
function createRegistrar(
  pluginId: string,
  initialState: Collection,
): {
  readonly ctx: Registrar;
  readonly revoke: () => void;
} {
  const { assertActive, revoke: revokeFlag } = createRevocation(
    `Registrar for plugin "${pluginId}"`,
    { contextKind: "registrar", pluginId },
  );
  let stateSlot: Collection | null = initialState;

  const revoke = (): void => {
    revokeFlag();
    stateSlot = null;
  };

  const ctx: Registrar = Object.freeze({
    id: pluginId,

    service(service: unknown, spec: unknown) {
      assertActive();
      const state = stateSlot!;

      const validatedService = validateService(
        service,
        `plugin "${pluginId}" r.service`,
      );
      const label = `service "${validatedService.id}" (plugin "${pluginId}")`;
      const validatedSpec = validateSpec<ServiceUnit["create"]>(
        spec,
        "create",
        "service",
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

      const unit: ServiceUnit = {
        kind: "service",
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
      state.units.push(unit);
    },

    task(name: unknown, spec: unknown) {
      assertActive();
      const state = stateSlot!;

      const taskName = assertValidId(
        name,
        `plugin "${pluginId}" r.task`,
        "name",
      );
      const label = `r.task "${taskName}" (plugin "${pluginId}")`;
      const validatedSpec = validateSpec<TaskUnit["execute"]>(
        spec,
        "execute",
        "task",
        label,
      );
      if (state.taskNames.has(taskName)) {
        throw new ZeroError(
          "DUPLICATE_TASK",
          `Task "${taskName}" is already registered in plugin "${pluginId}".`,
          { details: { taskName, pluginId } },
        );
      }
      state.taskNames.add(taskName);
      state.units.push({
        kind: "task",
        pluginId,
        taskName,
        label,
        deps: validatedSpec.deps,
        optDeps: validatedSpec.optDeps,
        execute: validatedSpec.fn,
      });
    },
    ext(hook: ExtHook) {
      assertActive();
      assertHookFunction(hook, "r.ext()", "ext");
      stateSlot!.extensions.push(hook);
    },
  });

  return { ctx, revoke };
}

/** All inputs have been snapshotted and identity-checked before any entry runs. */
export function collectPlugins(
  inputs: readonly ValidatedPlugin[],
  operation: "boot" | "mount" | "mountAll",
  emit?: HostEventEmitter,
): readonly CollectedPlugin[] {
  const providerByRef = new Map<AnyServiceDefinition, string>();
  const providerById = new Map<string, string>();
  return inputs.map(({ id: pluginId, ref, register }) => {
    const units: BootUnit[] = [];
    const extensions: ExtHook[] = [];
    const scope = createRegistrar(pluginId, {
      units,
      extensions,
      taskNames: new Set(),
      providerByRef,
      providerById,
    });
    try {
      let result: unknown;
      try {
        result = register(scope.ctx);
      } finally {
        // Even reading the return value's 'then' can execute user code.
        scope.revoke();
      }
      assertNotThenable(result, `Plugin "${pluginId}" register()`, {
        pluginId,
      });
      if (!units.length && !extensions.length) {
        throw new ZeroError(
          "INVALID_ARGUMENT",
          `Plugin "${pluginId}" has no declarations.`,
          {
            details: { context: "register()", field: "declarations" },
          },
        );
      }
    } catch (error) {
      emit?.({ type: "plugin:register:error", operation, pluginId, error });
      throw error;
    }
    return { ref, pluginId, units, extensions };
  });
}
