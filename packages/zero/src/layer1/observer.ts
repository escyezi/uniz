import type { AnyServiceDefinition } from "../layer0/index.ts";
import {
  type DisposeFailure,
  freezeDisposeFailures,
  ZeroError,
} from "./errors.ts";
import type { HostPhase } from "./phase.ts";
import type { BootUnit } from "./planner.ts";

/** Required dependency edge metadata exposed in boot plans (never includes service refs). */
export interface BootDepSnapshot {
  readonly key: string;
  readonly serviceId: string;
}

/** Optional dependency edge metadata exposed in boot plans (never includes service refs). */
export interface BootOptDepSnapshot {
  readonly key: string;
  readonly serviceId: string;
  readonly resolved: boolean;
}

/** Lightweight pure-data identity of a unit (`service` or `task`), free of dependency graph metadata and live refs. */
export type UnitIdentity =
  | {
      readonly kind: "service";
      readonly pluginId: string;
      readonly serviceId: string;
      readonly label: string;
    }
  | {
      readonly kind: "task";
      readonly pluginId: string;
      readonly taskName: string;
      readonly label: string;
    };

/** Ephemeral boot-plan descriptor of a unit including dependency edge metadata (emitted only via `boot:plan`). */
export type BootUnitDescriptor = UnitIdentity & {
  readonly deps: readonly BootDepSnapshot[];
  readonly optDeps: readonly BootOptDepSnapshot[];
};

/** Pure-data registration snapshot of a frozen service (never exposes token refs or instances). */
export interface ServiceSnapshot {
  readonly serviceId: string;
  readonly pluginId: string;
}

/** Pure-data snapshot of a committed plugin. */
export interface PluginSnapshot {
  readonly mounted: boolean;
  readonly removable: boolean;
  readonly pluginId: string;
  readonly disposeHookCount: number;
}

/** Deeply frozen, JSON-serializable snapshot of committed `Host` state returned by `host.inspect()`. */
export interface HostSnapshot {
  readonly phase: HostPhase;
  readonly plugins: readonly PluginSnapshot[];
  readonly services: readonly ServiceSnapshot[];
}

/** Synchronous, deterministic lifecycle events emitted to `HostOptions.onEvent`. */
export type HostEvent =
  | {
      readonly type: "phase:change";
      readonly from: HostPhase;
      readonly to: HostPhase;
    }
  | {
      readonly type: "boot:start";
      readonly pluginCount: number;
    }
  | {
      readonly type: "plugin:register:error";
      readonly operation: "boot" | "mount" | "mountAll";
      readonly pluginId: string;
      readonly error: unknown;
    }
  | {
      readonly type: "boot:plan";
      readonly pluginIds: readonly string[];
      readonly units: readonly BootUnitDescriptor[];
    }
  | {
      readonly type: "boot:unit:start";
      readonly unit: UnitIdentity;
    }
  | {
      readonly type: "boot:unit:end";
      readonly unit: UnitIdentity;
      readonly ok: true;
      readonly startHookCount: number;
      readonly stopHookCount: number;
      readonly disposeHookCount: number;
    }
  | {
      readonly type: "boot:unit:end";
      readonly unit: UnitIdentity;
      readonly ok: false;
      readonly error: unknown;
      readonly startHookCount: number;
      readonly stopHookCount: number;
      readonly disposeHookCount: number;
    }
  | {
      readonly type: "boot:rollback:start";
      readonly primaryError: unknown;
      readonly unitCount: number;
      readonly mountCount: number;
    }
  | {
      readonly type: "boot:rollback:end";
      readonly failures: readonly DisposeFailure[];
    }
  | {
      readonly type: "boot:end";
      readonly ok: true;
    }
  | {
      readonly type: "boot:end";
      readonly ok: false;
      readonly error: unknown;
    }
  | {
      readonly type: "start:start";
      readonly unitCount: number;
    }
  | {
      readonly type: "start:unit:start";
      readonly unit: UnitIdentity;
      readonly hookCount: number;
    }
  | {
      readonly type: "start:unit:end";
      readonly unit: UnitIdentity;
      readonly ok: true;
    }
  | {
      readonly type: "start:unit:end";
      readonly unit: UnitIdentity;
      readonly ok: false;
      readonly error: unknown;
    }
  | {
      readonly type: "start:rollback:start";
      readonly primaryError: unknown;
      readonly stopUnitCount: number;
      readonly mountCount: number;
      readonly disposeUnitCount: number;
    }
  | {
      readonly type: "start:rollback:end";
      readonly failures: readonly DisposeFailure[];
    }
  | {
      readonly type: "start:end";
      readonly ok: true;
    }
  | {
      readonly type: "start:end";
      readonly ok: false;
      readonly error: unknown;
    }
  | {
      readonly type: "stop:unit:start";
      readonly unit: UnitIdentity;
      readonly reason: "rollback" | "shutdown";
      readonly hookCount: number;
    }
  | {
      readonly type: "stop:unit:end";
      readonly unit: UnitIdentity;
      readonly reason: "rollback" | "shutdown";
      readonly failures: readonly DisposeFailure[];
    }
  | {
      readonly type: "mount:start";
      readonly pluginId: string;
      readonly batch: boolean;
    }
  | {
      readonly type: "mount:end";
      readonly pluginId: string;
      readonly batch: boolean;
      readonly ok: true;
      readonly disposeHookCount: number;
    }
  | {
      readonly type: "mount:end";
      readonly pluginId: string;
      readonly batch: boolean;
      readonly ok: false;
      readonly error: unknown;
      readonly extIndex: number;
    }
  | {
      readonly type: "unmount:start";
      readonly pluginId: string;
      readonly reason: "unmount" | "rollback" | "shutdown";
      readonly hookCount: number;
    }
  | {
      readonly type: "unmount:end";
      readonly pluginId: string;
      readonly reason: "unmount" | "rollback" | "shutdown";
      readonly failures: readonly DisposeFailure[];
    }
  | {
      readonly type: "dispose:unit:start";
      readonly unit: UnitIdentity;
      readonly reason: "rollback" | "shutdown";
      readonly hookCount: number;
    }
  | {
      readonly type: "dispose:unit:end";
      readonly unit: UnitIdentity;
      readonly reason: "rollback" | "shutdown";
      readonly failures: readonly DisposeFailure[];
    }
  | {
      readonly type: "shutdown:start";
      readonly fromPhase: "created" | "booted" | "starting" | "running";
      readonly stopUnitCount: number;
      readonly mountCount: number;
      readonly disposeUnitCount: number;
    }
  | {
      readonly type: "shutdown:end";
      readonly failures: readonly DisposeFailure[];
    };

/** Optional observer configuration passed to `createHost(options?)`. */
export interface HostOptions {
  /**
   * Synchronous lifecycle event observer. Return values are ignored (never awaited).
   * Inside this callback only pure inspection methods (`phase`, `inspect`) are allowed;
   * calling `use`, `tryUse`, or mutating host methods is rejected with `REENTRANT_OPERATION`.
   */
  readonly onEvent?: (event: HostEvent) => void;

  /**
   * Optional error sink invoked synchronously when `onEvent` throws.
   * Errors thrown here are isolated so host lifecycle transitions and teardown are never disrupted.
   */
  readonly onEventError?: (error: unknown, event: HostEvent) => void;
}

/** Internal safe synchronous event emitter. */
export type HostEventEmitter = (event: HostEvent) => void;

/** Validates and snapshots `createHost(options?)` in a single read per property. */
export function validateHostOptions(options: unknown): HostOptions {
  if (options === undefined) {
    return {};
  }
  if (
    typeof options !== "object" ||
    options === null ||
    Array.isArray(options)
  ) {
    throw new ZeroError(
      "INVALID_ARGUMENT",
      "createHost(options): options must be an object.",
      { details: { context: "createHost(options)" } },
    );
  }
  const record = options as Record<string, unknown>;
  const onEvent = record["onEvent"];
  const onEventError = record["onEventError"];
  if (onEvent !== undefined && typeof onEvent !== "function") {
    throw new ZeroError(
      "INVALID_ARGUMENT",
      "createHost(options): onEvent must be a function.",
      { details: { context: "createHost(options)", field: "onEvent" } },
    );
  }
  if (onEventError !== undefined && typeof onEventError !== "function") {
    throw new ZeroError(
      "INVALID_ARGUMENT",
      "createHost(options): onEventError must be a function.",
      { details: { context: "createHost(options)", field: "onEventError" } },
    );
  }
  return {
    ...(onEvent !== undefined
      ? { onEvent: onEvent as (event: HostEvent) => void }
      : {}),
    ...(onEventError !== undefined
      ? {
          onEventError: onEventError as (
            error: unknown,
            event: HostEvent,
          ) => void,
        }
      : {}),
  };
}

function freezeHostEvent(event: HostEvent): HostEvent {
  switch (event.type) {
    case "boot:plan":
      return Object.freeze({
        type: event.type,
        pluginIds: Object.freeze([...event.pluginIds]),
        units: Object.freeze([...event.units]),
      });
    case "boot:rollback:end":
    case "start:rollback:end":
    case "stop:unit:end":
    case "unmount:end":
    case "dispose:unit:end":
    case "shutdown:end":
      return Object.freeze({
        ...event,
        failures: freezeDisposeFailures(event.failures),
      });
    default:
      return Object.freeze({ ...event });
  }
}

/** Creates an isolated, re-entrancy-guarded event emitter when `onEvent` is configured, or `undefined` otherwise. */
export function createHostEventEmitter(
  options: HostOptions,
  runObserver: (fn: () => void) => void,
): HostEventEmitter | undefined {
  const { onEvent, onEventError } = options;
  if (!onEvent) {
    return undefined;
  }
  return (event: HostEvent): void => {
    const frozenEvent = freezeHostEvent(event);
    runObserver(() => {
      try {
        onEvent(frozenEvent);
      } catch (error) {
        if (onEventError) {
          try {
            onEventError(error, frozenEvent);
          } catch {
            // Isolate observer error handler failures so host lifecycle is never disrupted.
          }
        }
      }
    });
  };
}

/** Creates a deeply frozen `UnitIdentity` with no dependency edges or live service references. */
export function freezeUnitIdentity(unit: UnitIdentity): UnitIdentity {
  return Object.freeze(
    unit.kind === "service"
      ? {
          kind: "service" as const,
          pluginId: unit.pluginId,
          serviceId: unit.serviceId,
          label: unit.label,
        }
      : {
          kind: "task" as const,
          pluginId: unit.pluginId,
          taskName: unit.taskName,
          label: unit.label,
        },
  );
}

/** Builds deeply frozen `BootUnitDescriptor` entries for a `boot:plan` event without retaining live service references. */
export function buildBootPlanDescriptors(
  orderedUnits: readonly BootUnit[],
): readonly BootUnitDescriptor[] {
  const providedRefs = new Set<AnyServiceDefinition>();
  for (const unit of orderedUnits) {
    if (unit.kind === "service") {
      providedRefs.add(unit.service);
    }
  }
  return Object.freeze(
    orderedUnits.map((unit) => {
      const deps = Object.freeze(
        unit.deps.map(([key, dep]) =>
          Object.freeze({ key, serviceId: dep.id }),
        ),
      );
      const optDeps = Object.freeze(
        unit.optDeps.map(([key, dep]) =>
          Object.freeze({
            key,
            serviceId: dep.id,
            resolved: providedRefs.has(dep.ref),
          }),
        ),
      );
      return Object.freeze(
        unit.kind === "service"
          ? {
              kind: "service" as const,
              pluginId: unit.pluginId,
              serviceId: unit.serviceId,
              label: unit.label,
              deps,
              optDeps,
            }
          : {
              kind: "task" as const,
              pluginId: unit.pluginId,
              taskName: unit.taskName,
              label: unit.label,
              deps,
              optDeps,
            },
      );
    }),
  );
}
