import type { AnyServiceDefinition } from "../layer0/index.ts";
import { ZeroError } from "./errors.ts";
import type { ServiceSnapshot } from "./observer.ts";
import { type DepSnapshot, validateService } from "./validate.ts";

/** Lifecycle phase of the static service binding table. */
export type ServiceRegistryPhase = "writable" | "frozen" | "cleared";

/** Input describing one resolved static service binding to store in `ServiceRegistry`. */
export interface ServiceBindingInput {
  readonly service: AnyServiceDefinition;
  readonly serviceId: string;
  readonly pluginId: string;
  readonly value: unknown;
}

interface ServiceBinding {
  readonly value: unknown;
  readonly serviceId: string;
  readonly pluginId: string;
}

/** Read-only view of the frozen service binding table exposed to dynamic plugins and host reads. */
export interface ReadonlyServiceRegistry {
  /** Reads a required service from the frozen binding table by `ServiceDefinition` object reference. */
  getRequired<T>(service: unknown, context: string): T;

  /** Reads an optional service from the frozen binding table by `ServiceDefinition` object reference. */
  getOptional<T>(service: unknown, context: string): T | undefined;
}

/**
 * Monotonic static service binding table (`writable -> frozen -> cleared`).
 * Populated during static boot, frozen before dynamic plugins mount, and cleared on rollback or shutdown.
 */
export interface ServiceRegistry extends ReadonlyServiceRegistry {
  /** Returns the current registry lifecycle phase. */
  phase(): ServiceRegistryPhase;

  /**
   * Binds a resolved static service implementation while the registry is `"writable"`.
   * Expects `serviceId` to already be snapshotted at registration time so unfrozen descriptors
   * are never re-read.
   *
   * @throws {ZeroError} With `INVALID_PHASE`, `INVALID_SERVICE_VALUE`, or `DUPLICATE_SERVICE`.
   */
  bind(entry: ServiceBindingInput): void;

  /**
   * Captures a frozen readonly dependency bag from currently bound services for a boot unit.
   *
   * @throws {ZeroError} With `INVALID_PHASE` when the registry has been cleared.
   */
  snapshotDeps(snapshot: DepSnapshot): Readonly<Record<string, unknown>>;

  /**
   * Returns a deeply frozen pure-data snapshot of static service bindings in bind order
   * while `"frozen"`, or an empty frozen array while `"writable"` or `"cleared"`.
   */
  listServices(): readonly ServiceSnapshot[];

  /**
   * Freezes the binding table, disallowing further writes and enabling `getRequired` / `getOptional`.
   *
   * @throws {ZeroError} With `INVALID_PHASE` when called outside `"writable"`.
   */
  freeze(): void;

  /** Releases all stored bindings and transitions monotonically to `"cleared"` (idempotent). */
  clear(): void;
}

const EMPTY_FROZEN_BAG: Readonly<Record<string, never>> = Object.freeze({});
const EMPTY_SERVICE_SNAPSHOTS: readonly ServiceSnapshot[] = Object.freeze([]);

/** Creates an isolated static `ServiceRegistry` instance. */
export function createServiceRegistry(): ServiceRegistry {
  let currentPhase: ServiceRegistryPhase = "writable";
  const byRef = new Map<AnyServiceDefinition, ServiceBinding>();
  const byId = new Map<string, ServiceBinding>();

  const assertFrozen = (context: string): void => {
    if (currentPhase !== "frozen") {
      throw new ZeroError(
        "INVALID_PHASE",
        `${context}: service registry is "${currentPhase}" and not frozen for runtime reads.`,
        { details: { operation: context, phase: currentPhase } },
      );
    }
  };

  return {
    phase(): ServiceRegistryPhase {
      return currentPhase;
    },

    bind(entry: ServiceBindingInput): void {
      if (currentPhase !== "writable") {
        throw new ZeroError(
          "INVALID_PHASE",
          `Cannot bind service "${entry.serviceId}" while service registry is "${currentPhase}".`,
          { details: { operation: "registry.bind()", phase: currentPhase } },
        );
      }
      if (entry.value === undefined) {
        throw new ZeroError(
          "INVALID_SERVICE_VALUE",
          `Service "${entry.serviceId}" (plugin "${entry.pluginId}") cannot be bound to undefined.`,
          {
            details: {
              serviceId: entry.serviceId,
              pluginId: entry.pluginId,
            },
          },
        );
      }
      const existingRef = byRef.get(entry.service);
      if (existingRef !== undefined) {
        throw new ZeroError(
          "DUPLICATE_SERVICE",
          `Service "${entry.serviceId}" is already bound by plugin "${existingRef.pluginId}".`,
          {
            details: {
              serviceId: entry.serviceId,
              pluginId: entry.pluginId,
              existingPluginId: existingRef.pluginId,
              sameReference: true,
            },
          },
        );
      }
      const existingId = byId.get(entry.serviceId);
      if (existingId !== undefined) {
        throw new ZeroError(
          "DUPLICATE_SERVICE",
          `Service id "${entry.serviceId}" is already bound by plugin "${existingId.pluginId}" (different ServiceDefinition reference).`,
          {
            details: {
              serviceId: entry.serviceId,
              pluginId: entry.pluginId,
              existingPluginId: existingId.pluginId,
              sameReference: false,
            },
          },
        );
      }

      const binding: ServiceBinding = {
        value: entry.value,
        serviceId: entry.serviceId,
        pluginId: entry.pluginId,
      };
      byRef.set(entry.service, binding);
      byId.set(entry.serviceId, binding);
    },

    snapshotDeps(snapshot: DepSnapshot): Readonly<Record<string, unknown>> {
      if (currentPhase === "cleared") {
        throw new ZeroError(
          "INVALID_PHASE",
          "Cannot snapshot dependencies after service registry has been cleared.",
          {
            details: {
              operation: "registry.snapshotDeps()",
              phase: currentPhase,
            },
          },
        );
      }
      if (snapshot.length === 0) {
        return EMPTY_FROZEN_BAG;
      }
      // Object.fromEntries uses CreateDataProperty semantics, so keys like "__proto__" become safe own properties.
      return Object.freeze(
        Object.fromEntries(
          snapshot.map(([key, dep]) => [key, byRef.get(dep.ref)?.value]),
        ),
      );
    },

    listServices(): readonly ServiceSnapshot[] {
      if (currentPhase !== "frozen" || byRef.size === 0) {
        return EMPTY_SERVICE_SNAPSHOTS;
      }
      const list: ServiceSnapshot[] = [];
      for (const binding of byRef.values()) {
        list.push(
          Object.freeze({
            serviceId: binding.serviceId,
            pluginId: binding.pluginId,
          }),
        );
      }
      return Object.freeze(list);
    },

    freeze(): void {
      if (currentPhase !== "writable") {
        throw new ZeroError(
          "INVALID_PHASE",
          `Cannot freeze service registry while phase is "${currentPhase}".`,
          { details: { operation: "registry.freeze()", phase: currentPhase } },
        );
      }
      currentPhase = "frozen";
    },

    getRequired<T>(service: unknown, context: string): T {
      assertFrozen(context);
      const validated = validateService(service, context);
      const binding = byRef.get(validated.ref);
      if (binding === undefined) {
        const sameId = byId.get(validated.id);
        if (sameId !== undefined) {
          throw new ZeroError(
            "SERVICE_NOT_FOUND",
            `${context}: service "${validated.id}" was not provided for this ServiceDefinition reference; another ServiceDefinition with the same id was provided by plugin "${sameId.pluginId}".`,
            {
              details: {
                serviceId: validated.id,
                context,
                sameIdProviderPluginId: sameId.pluginId,
              },
            },
          );
        }
        throw new ZeroError(
          "SERVICE_NOT_FOUND",
          `${context}: service "${validated.id}" has no static provider.`,
          { details: { serviceId: validated.id, context } },
        );
      }
      return binding.value as T;
    },

    getOptional<T>(service: unknown, context: string): T | undefined {
      assertFrozen(context);
      const validated = validateService(service, context);
      return byRef.get(validated.ref)?.value as T | undefined;
    },

    clear(): void {
      byRef.clear();
      byId.clear();
      currentPhase = "cleared";
    },
  };
}
