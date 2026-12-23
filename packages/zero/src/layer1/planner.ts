import type { AnyServiceDefinition, BootContext } from "../layer0/index.ts";
import { createDuplicateServiceError, ZeroError } from "./errors.ts";
import type { DepSnapshot } from "./validate.ts";

/** Boot-graph node representing a `r.service(service, spec)` declaration. */
export interface ServiceUnit {
  readonly kind: "service";
  readonly pluginId: string;
  readonly service: AnyServiceDefinition;
  readonly serviceId: string;
  readonly label: string;
  readonly deps: DepSnapshot;
  readonly optDeps: DepSnapshot;
  readonly create: (ctx: BootContext<unknown, unknown>) => unknown;
}

/** Boot-graph node representing a `r.task(name, spec)` declaration. */
export interface TaskUnit {
  readonly kind: "task";
  readonly pluginId: string;
  readonly taskName: string;
  readonly label: string;
  readonly deps: DepSnapshot;
  readonly optDeps: DepSnapshot;
  readonly execute: (
    ctx: BootContext<unknown, unknown>,
  ) => void | Promise<void>;
}

/** Node in the boot dependency graph. */
export type BootUnit = ServiceUnit | TaskUnit;

/**
 * Purely validates boot-unit graph dependencies (provider ref/id uniqueness,
 * per-plugin `r.task` name uniqueness, required dependency completeness, and effective
 * graph acyclicity including registered `optDeps`) and returns a deterministic forward
 * topological execution order.
 *
 * @throws {ZeroError} With `DUPLICATE_SERVICE`, `DUPLICATE_TASK`, `MISSING_DEPENDENCY`, or `DEPENDENCY_CYCLE`.
 */
export function planBoot(units: readonly BootUnit[]): readonly BootUnit[] {
  const providerByRef = new Map<AnyServiceDefinition, ServiceUnit>();
  const providerById = new Map<string, ServiceUnit>();
  const taskNamesByPlugin = new Map<string, Set<string>>();

  for (const unit of units) {
    if (unit.kind === "task") {
      let seenNames = taskNamesByPlugin.get(unit.pluginId);
      if (seenNames === undefined) {
        seenNames = new Set();
        taskNamesByPlugin.set(unit.pluginId, seenNames);
      }
      if (seenNames.has(unit.taskName)) {
        throw new ZeroError(
          "DUPLICATE_TASK",
          `Task "${unit.taskName}" is already registered in plugin "${unit.pluginId}".`,
          { details: { taskName: unit.taskName, pluginId: unit.pluginId } },
        );
      }
      seenNames.add(unit.taskName);
      continue;
    }

    const existingRef = providerByRef.get(unit.service);
    if (existingRef !== undefined) {
      throw createDuplicateServiceError({
        serviceId: unit.serviceId,
        pluginId: unit.pluginId,
        existingPluginId: existingRef.pluginId,
        sameReference: true,
        verb: "provided",
      });
    }
    const existingId = providerById.get(unit.serviceId);
    if (existingId !== undefined) {
      throw createDuplicateServiceError({
        serviceId: unit.serviceId,
        pluginId: unit.pluginId,
        existingPluginId: existingId.pluginId,
        sameReference: false,
        verb: "provided",
      });
    }
    providerByRef.set(unit.service, unit);
    providerById.set(unit.serviceId, unit);
  }

  // Resolve effective dependency edges upfront: all `deps` plus registered `optDeps`.
  const edges = new Map<BootUnit, readonly ServiceUnit[]>();
  for (const unit of units) {
    const upstreams: ServiceUnit[] = [];
    const seen = new Set<ServiceUnit>();

    for (const [key, dep] of unit.deps) {
      const upstream = providerByRef.get(dep.ref);
      if (!upstream) {
        const sameId = providerById.get(dep.id);
        if (sameId) {
          throw new ZeroError(
            "MISSING_DEPENDENCY",
            `${unit.label} requires service "${dep.id}" (deps.${key}), which is not provided for this ServiceDefinition reference; another ServiceDefinition with the same id was provided by plugin "${sameId.pluginId}".`,
            {
              details: {
                unitLabel: unit.label,
                pluginId: unit.pluginId,
                depKey: key,
                serviceId: dep.id,
                sameIdProviderPluginId: sameId.pluginId,
              },
            },
          );
        }
        throw new ZeroError(
          "MISSING_DEPENDENCY",
          `${unit.label} requires service "${dep.id}" (deps.${key}), which has no provider.`,
          {
            details: {
              unitLabel: unit.label,
              pluginId: unit.pluginId,
              depKey: key,
              serviceId: dep.id,
            },
          },
        );
      }
      if (!seen.has(upstream)) {
        seen.add(upstream);
        upstreams.push(upstream);
      }
    }

    // Unregistered optDeps (including same-id different-ref tokens) are silently ignored to preserve private service isolation.
    for (const [, dep] of unit.optDeps) {
      const upstream = providerByRef.get(dep.ref);
      if (upstream && !seen.has(upstream)) {
        seen.add(upstream);
        upstreams.push(upstream);
      }
    }

    edges.set(unit, upstreams);
  }

  const visitState = new Map<BootUnit, 0 | 1 | 2>();
  const stack: BootUnit[] = [];
  const order: BootUnit[] = [];

  const visit = (unit: BootUnit): void => {
    const state = visitState.get(unit) ?? 0;
    if (state === 2) {
      return;
    }
    if (state === 1) {
      const cycleStart = stack.indexOf(unit);
      const cycle = [...stack.slice(cycleStart), unit].map((item) =>
        item.kind === "service" ? item.serviceId : item.label,
      );
      throw new ZeroError(
        "DEPENDENCY_CYCLE",
        `Boot dependency cycle detected: ${cycle.join(" -> ")}.`,
        { details: { cycle } },
      );
    }

    visitState.set(unit, 1);
    stack.push(unit);

    for (const upstream of edges.get(unit)!) {
      visit(upstream);
    }

    stack.pop();
    visitState.set(unit, 2);
    order.push(unit);
  };

  for (const unit of units) {
    visit(unit);
  }

  return order;
}
