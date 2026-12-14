import type { AnyServiceDefinition, BootContext } from "../layer0/index.ts";
import { ZeroError } from "./errors.ts";
import {
  type BootUnitDescriptor,
  freezeBootUnitDescriptor,
} from "./observer.ts";
import type { DepSnapshot } from "./validate.ts";

/** Boot-graph node representing a `boot.provide(service, spec)` declaration. */
export interface ProvideUnit {
  readonly kind: "provide";
  readonly pluginId: string;
  readonly service: AnyServiceDefinition;
  readonly serviceId: string;
  readonly label: string;
  readonly deps: DepSnapshot;
  readonly optDeps: DepSnapshot;
  readonly create: (ctx: BootContext<unknown, unknown>) => unknown;
}

/** Boot-graph node representing a `boot.run(name, spec)` declaration. */
export interface RunUnit {
  readonly kind: "run";
  readonly pluginId: string;
  readonly runName: string;
  readonly label: string;
  readonly deps: DepSnapshot;
  readonly optDeps: DepSnapshot;
  readonly execute: (
    ctx: BootContext<unknown, unknown>,
  ) => void | Promise<void>;
}

/** Node in the static boot dependency graph. */
export type BootUnit = ProvideUnit | RunUnit;

/** Planned static boot unit paired with its pure-data, reference-free descriptor. */
export interface PlannedBootUnit {
  readonly unit: BootUnit;
  readonly descriptor: BootUnitDescriptor;
}

/**
 * Purely validates static boot-unit graph dependencies (provider ref/id uniqueness,
 * per-plugin `boot.run` name uniqueness, required dependency completeness, and effective
 * graph acyclicity including registered `optDeps`) and returns a deterministic forward
 * topological execution order paired with pure-data unit descriptors.
 *
 * @throws {ZeroError} With `DUPLICATE_SERVICE`, `DUPLICATE_RUN`, `MISSING_DEPENDENCY`, or `DEPENDENCY_CYCLE`.
 */
export function planStaticBoot(
  units: readonly BootUnit[],
): readonly PlannedBootUnit[] {
  const providerByRef = new Map<AnyServiceDefinition, ProvideUnit>();
  const providerById = new Map<string, ProvideUnit>();
  const runNamesByPlugin = new Map<string, Set<string>>();

  for (const unit of units) {
    if (unit.kind === "run") {
      let seenNames = runNamesByPlugin.get(unit.pluginId);
      if (seenNames === undefined) {
        seenNames = new Set();
        runNamesByPlugin.set(unit.pluginId, seenNames);
      }
      if (seenNames.has(unit.runName)) {
        throw new ZeroError(
          "DUPLICATE_RUN",
          `Boot run "${unit.runName}" is already registered in plugin "${unit.pluginId}".`,
          { details: { runName: unit.runName, pluginId: unit.pluginId } },
        );
      }
      seenNames.add(unit.runName);
      continue;
    }

    const existingRef = providerByRef.get(unit.service);
    if (existingRef !== undefined) {
      throw new ZeroError(
        "DUPLICATE_SERVICE",
        `Service "${unit.serviceId}" is already provided by plugin "${existingRef.pluginId}".`,
        {
          details: {
            serviceId: unit.serviceId,
            pluginId: unit.pluginId,
            existingPluginId: existingRef.pluginId,
            sameReference: true,
          },
        },
      );
    }
    const existingId = providerById.get(unit.serviceId);
    if (existingId !== undefined) {
      throw new ZeroError(
        "DUPLICATE_SERVICE",
        `Service id "${unit.serviceId}" is already provided by plugin "${existingId.pluginId}" (different ServiceDefinition reference).`,
        {
          details: {
            serviceId: unit.serviceId,
            pluginId: unit.pluginId,
            existingPluginId: existingId.pluginId,
            sameReference: false,
          },
        },
      );
    }
    providerByRef.set(unit.service, unit);
    providerById.set(unit.serviceId, unit);
  }

  // Resolve effective dependency edges upfront: all `deps` plus registered `optDeps`.
  const edges = new Map<BootUnit, readonly ProvideUnit[]>();
  const descriptors = new Map<BootUnit, BootUnitDescriptor>();
  for (const unit of units) {
    const upstreams: ProvideUnit[] = [];
    const seen = new Set<ProvideUnit>();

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
          `${unit.label} requires service "${dep.id}" (deps.${key}), which has no static provider.`,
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
    const optDepSnapshots = unit.optDeps.map(([key, dep]) => {
      const upstream = providerByRef.get(dep.ref);
      if (upstream && !seen.has(upstream)) {
        seen.add(upstream);
        upstreams.push(upstream);
      }
      return {
        key,
        serviceId: dep.id,
        resolved: upstream !== undefined,
      };
    });

    edges.set(unit, upstreams);
    descriptors.set(
      unit,
      freezeBootUnitDescriptor(
        unit.kind === "provide"
          ? {
              kind: "provide",
              pluginId: unit.pluginId,
              serviceId: unit.serviceId,
              label: unit.label,
              deps: unit.deps.map(([key, dep]) => ({
                key,
                serviceId: dep.id,
              })),
              optDeps: optDepSnapshots,
            }
          : {
              kind: "run",
              pluginId: unit.pluginId,
              runName: unit.runName,
              label: unit.label,
              deps: unit.deps.map(([key, dep]) => ({
                key,
                serviceId: dep.id,
              })),
              optDeps: optDepSnapshots,
            },
      ),
    );
  }

  const visitState = new Map<BootUnit, 0 | 1 | 2>();
  const stack: BootUnit[] = [];
  const order: PlannedBootUnit[] = [];

  const visit = (unit: BootUnit): void => {
    const state = visitState.get(unit) ?? 0;
    if (state === 2) {
      return;
    }
    if (state === 1) {
      const cycleStart = stack.indexOf(unit);
      const cycle = [...stack.slice(cycleStart), unit].map((item) =>
        item.kind === "provide" ? item.serviceId : item.label,
      );
      throw new ZeroError(
        "DEPENDENCY_CYCLE",
        `Static dependency cycle detected: ${cycle.join(" -> ")}.`,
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
    order.push({ unit, descriptor: descriptors.get(unit)! });
  };

  for (const unit of units) {
    visit(unit);
  }

  return order;
}
