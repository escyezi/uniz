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

/** Lightweight pure-data identity of a static unit (`provide` or `run`), free of dependency graph metadata and live refs. */
export type StaticUnitIdentity =
  | {
      readonly kind: "provide";
      readonly pluginId: string;
      readonly serviceId: string;
      readonly label: string;
    }
  | {
      readonly kind: "run";
      readonly pluginId: string;
      readonly runName: string;
      readonly label: string;
    };

/** Ephemeral boot-plan descriptor of a static unit including dependency edge metadata (emitted only via `boot:plan`). */
export type BootUnitDescriptor = StaticUnitIdentity & {
  readonly deps: readonly BootDepSnapshot[];
  readonly optDeps: readonly BootOptDepSnapshot[];
};

/** Pure-data registration snapshot of a frozen static service (never exposes token refs or instances). */
export interface ServiceSnapshot {
  readonly serviceId: string;
  readonly pluginId: string;
}

/** Pure-data snapshot of a currently mounted dynamic plugin. */
export interface DynamicPluginSnapshot {
  readonly pluginId: string;
  readonly disposeHookCount: number;
}

/** Deeply frozen, JSON-serializable snapshot of committed `Host` state returned by `host.inspect()`. */
export interface HostSnapshot {
  readonly phase: HostPhase;
  readonly staticPlugins: readonly string[];
  readonly services: readonly ServiceSnapshot[];
  readonly dynamicPlugins: readonly DynamicPluginSnapshot[];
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
      readonly type: "boot:plan";
      readonly staticPlugins: readonly string[];
      readonly units: readonly BootUnitDescriptor[];
    }
  | {
      readonly type: "boot:unit:start";
      readonly unit: StaticUnitIdentity;
    }
  | {
      readonly type: "boot:unit:end";
      readonly unit: StaticUnitIdentity;
      readonly ok: true;
      readonly startHookCount: number;
      readonly stopHookCount: number;
      readonly disposeHookCount: number;
    }
  | {
      readonly type: "boot:unit:end";
      readonly unit: StaticUnitIdentity;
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
      readonly type: "static:start:start";
      readonly unit: StaticUnitIdentity;
      readonly hookCount: number;
    }
  | {
      readonly type: "static:start:end";
      readonly unit: StaticUnitIdentity;
      readonly ok: true;
    }
  | {
      readonly type: "static:start:end";
      readonly unit: StaticUnitIdentity;
      readonly ok: false;
      readonly error: unknown;
    }
  | {
      readonly type: "start:rollback:start";
      readonly primaryError: unknown;
      readonly staticStopUnitCount: number;
      readonly dynamicCount: number;
      readonly staticDisposeUnitCount: number;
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
      readonly type: "static:stop:start";
      readonly unit: StaticUnitIdentity;
      readonly reason: "rollback" | "shutdown";
      readonly hookCount: number;
    }
  | {
      readonly type: "static:stop:end";
      readonly unit: StaticUnitIdentity;
      readonly reason: "rollback" | "shutdown";
      readonly failures: readonly DisposeFailure[];
    }
  | {
      readonly type: "dynamic:mount:start";
      readonly pluginId: string;
      readonly batch: boolean;
    }
  | {
      readonly type: "dynamic:mount:end";
      readonly pluginId: string;
      readonly batch: boolean;
      readonly ok: true;
      readonly disposeHookCount: number;
    }
  | {
      readonly type: "dynamic:mount:end";
      readonly pluginId: string;
      readonly batch: boolean;
      readonly ok: false;
      readonly error: unknown;
      readonly rollbackFailures: readonly DisposeFailure[];
    }
  | {
      readonly type: "dynamic:unmount:start";
      readonly pluginId: string;
      readonly reason: "unmount" | "rollback" | "shutdown";
      readonly hookCount: number;
    }
  | {
      readonly type: "dynamic:unmount:end";
      readonly pluginId: string;
      readonly reason: "unmount" | "rollback" | "shutdown";
      readonly failures: readonly DisposeFailure[];
    }
  | {
      readonly type: "static:dispose:start";
      readonly unit: StaticUnitIdentity;
      readonly reason: "rollback" | "shutdown";
      readonly hookCount: number;
    }
  | {
      readonly type: "static:dispose:end";
      readonly unit: StaticUnitIdentity;
      readonly reason: "rollback" | "shutdown";
      readonly failures: readonly DisposeFailure[];
    }
  | {
      readonly type: "shutdown:start";
      readonly fromPhase: "created" | "booted" | "starting" | "running";
      readonly staticStopUnitCount: number;
      readonly dynamicCount: number;
      readonly staticDisposeUnitCount: number;
    }
  | {
      readonly type: "shutdown:end";
      readonly failures: readonly DisposeFailure[];
    };

/** Optional observer configuration passed to `createHost(options?)`. */
export interface HostOptions {
  /**
   * Synchronous lifecycle event observer. Return values are ignored (never awaited).
   * Inside this callback only pure inspection methods (`phase`, `mountedPlugins`, `inspect`) are allowed;
   * calling `use`, `tryUse`, or mutating host methods is rejected with `REENTRANT_OPERATION`.
   */
  readonly onEvent?: (event: HostEvent) => void;

  /**
   * Optional error sink invoked synchronously when `onEvent` throws.
   * Errors thrown here are isolated so host lifecycle transitions and teardown are never disrupted.
   */
  readonly onEventError?: (error: unknown, event: HostEvent) => void;
}

/** Validated and snapshotted `createHost(options?)` callbacks. */
export interface ValidatedHostOptions {
  readonly onEvent?: (event: HostEvent) => void;
  readonly onEventError?: (error: unknown, event: HostEvent) => void;
}

/** Internal safe synchronous event emitter. */
export type HostEventEmitter = (event: HostEvent) => void;

/** Validates and snapshots `createHost(options?)` in a single read per property. */
export function validateHostOptions(options: unknown): ValidatedHostOptions {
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
        staticPlugins: Object.freeze([...event.staticPlugins]),
        units: Object.freeze([...event.units]),
      });
    case "boot:rollback:end":
    case "start:rollback:end":
    case "static:stop:end":
    case "dynamic:unmount:end":
    case "static:dispose:end":
    case "shutdown:end":
      return Object.freeze({
        ...event,
        failures: freezeDisposeFailures(event.failures),
      });
    case "dynamic:mount:end":
      return event.ok
        ? Object.freeze({ ...event })
        : Object.freeze({
            ...event,
            rollbackFailures: freezeDisposeFailures(event.rollbackFailures),
          });
    default:
      return Object.freeze({ ...event });
  }
}

/** Creates an isolated, re-entrancy-guarded event emitter when `onEvent` is configured, or `undefined` otherwise. */
export function createHostEventEmitter(
  options: ValidatedHostOptions,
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

/** Creates a deeply frozen `StaticUnitIdentity` with no dependency edges or live service references. */
export function freezeStaticUnitIdentity(
  unit: StaticUnitIdentity,
): StaticUnitIdentity {
  return Object.freeze(
    unit.kind === "provide"
      ? {
          kind: "provide" as const,
          pluginId: unit.pluginId,
          serviceId: unit.serviceId,
          label: unit.label,
        }
      : {
          kind: "run" as const,
          pluginId: unit.pluginId,
          runName: unit.runName,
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
    if (unit.kind === "provide") {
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
        unit.kind === "provide"
          ? {
              kind: "provide" as const,
              pluginId: unit.pluginId,
              serviceId: unit.serviceId,
              label: unit.label,
              deps,
              optDeps,
            }
          : {
              kind: "run" as const,
              pluginId: unit.pluginId,
              runName: unit.runName,
              label: unit.label,
              deps,
              optDeps,
            },
      );
    }),
  );
}
