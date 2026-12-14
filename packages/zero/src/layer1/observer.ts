import {
  type DisposeFailure,
  freezeDisposeFailures,
  ZeroError,
} from "./errors.ts";
import type { HostPhase } from "./phase.ts";

/** Execution status of a static boot unit observed via `host.inspect()`. */
export type BootUnitStatus =
  "pending" | "running" | "ready" | "failed" | "disposing" | "disposed";

/** Required dependency edge metadata exposed in boot plans and snapshots (never includes service refs). */
export interface BootDepSnapshot {
  readonly key: string;
  readonly serviceId: string;
}

/** Optional dependency edge metadata exposed in boot plans and snapshots (never includes service refs). */
export interface BootOptDepSnapshot {
  readonly key: string;
  readonly serviceId: string;
  readonly resolved: boolean;
}

interface BootUnitDescriptorBase {
  readonly pluginId: string;
  readonly label: string;
  readonly deps: readonly BootDepSnapshot[];
  readonly optDeps: readonly BootOptDepSnapshot[];
}

/** Pure-data descriptor of a static boot unit (`provide` or `run`). */
export type BootUnitDescriptor =
  | (BootUnitDescriptorBase & {
      readonly kind: "provide";
      readonly serviceId: string;
    })
  | (BootUnitDescriptorBase & {
      readonly kind: "run";
      readonly runName: string;
    });

/** Pure-data live status snapshot of a static boot unit. */
export type BootUnitSnapshot = BootUnitDescriptor & {
  readonly status: BootUnitStatus;
  readonly disposeHookCount: number;
};

/** Pure-data registration snapshot of a static service (never exposes token refs or instances). */
export interface ServiceSnapshot {
  readonly serviceId: string;
  readonly pluginId: string;
  readonly bound: boolean;
}

/** Pure-data snapshot of a currently mounted dynamic plugin. */
export interface DynamicPluginSnapshot {
  readonly pluginId: string;
  readonly disposeHookCount: number;
}

/** In-progress host operation visible via `host.inspect()` during boot, mount/unmount, or shutdown. */
export type ActiveOperationSnapshot =
  | { readonly kind: "boot_collect"; readonly pluginId?: string }
  | {
      readonly kind: "boot_unit";
      readonly pluginId: string;
      readonly unitLabel: string;
    }
  | {
      readonly kind: "boot_rollback";
      readonly pluginId?: string;
      readonly unitLabel?: string;
    }
  | {
      readonly kind: "dynamic_mount";
      readonly pluginId: string;
      readonly batch: boolean;
    }
  | {
      readonly kind: "dynamic_unmount";
      readonly pluginId: string;
      readonly reason: "unmount" | "rollback" | "shutdown";
    }
  | {
      readonly kind: "static_dispose";
      readonly pluginId: string;
      readonly unitLabel: string;
    };

/** Deeply frozen, JSON-serializable snapshot of a `Host` returned by `host.inspect()`. */
export interface HostSnapshot {
  readonly phase: HostPhase;
  readonly staticPlugins: readonly string[];
  readonly bootUnits: readonly BootUnitSnapshot[];
  readonly services: readonly ServiceSnapshot[];
  readonly dynamicPlugins: readonly DynamicPluginSnapshot[];
  readonly activeOperation?: ActiveOperationSnapshot;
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
      readonly unit: BootUnitDescriptor;
    }
  | {
      readonly type: "boot:unit:end";
      readonly unit: BootUnitDescriptor;
      readonly ok: true;
      readonly disposeHookCount: number;
    }
  | {
      readonly type: "boot:unit:end";
      readonly unit: BootUnitDescriptor;
      readonly ok: false;
      readonly error: unknown;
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
      readonly unit: BootUnitDescriptor;
      readonly reason: "rollback" | "shutdown";
      readonly hookCount: number;
    }
  | {
      readonly type: "static:dispose:end";
      readonly unit: BootUnitDescriptor;
      readonly reason: "rollback" | "shutdown";
      readonly failures: readonly DisposeFailure[];
    }
  | {
      readonly type: "shutdown:start";
      readonly fromPhase: "created" | "running";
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
  const onEvent = record.onEvent;
  const onEventError = record.onEventError;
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

/** Creates a deeply frozen `BootUnitDescriptor` with no live service references. */
export function freezeBootUnitDescriptor(
  descriptor: BootUnitDescriptor,
): BootUnitDescriptor {
  const deps = Object.freeze(
    descriptor.deps.map((dep) =>
      Object.freeze({ key: dep.key, serviceId: dep.serviceId }),
    ),
  );
  const optDeps = Object.freeze(
    descriptor.optDeps.map((dep) =>
      Object.freeze({
        key: dep.key,
        serviceId: dep.serviceId,
        resolved: dep.resolved,
      }),
    ),
  );
  return Object.freeze(
    descriptor.kind === "provide"
      ? {
          kind: "provide" as const,
          pluginId: descriptor.pluginId,
          serviceId: descriptor.serviceId,
          label: descriptor.label,
          deps,
          optDeps,
        }
      : {
          kind: "run" as const,
          pluginId: descriptor.pluginId,
          runName: descriptor.runName,
          label: descriptor.label,
          deps,
          optDeps,
        },
  );
}

/** Creates a frozen copy of an `ActiveOperationSnapshot`. */
export function freezeActiveOperation(
  active: ActiveOperationSnapshot | undefined,
): ActiveOperationSnapshot | undefined {
  return active ? Object.freeze({ ...active }) : undefined;
}
