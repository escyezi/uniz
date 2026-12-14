import type { ServiceDefinition, ServiceImplementation } from "./service.ts";

type EmptyDeps = Record<never, never>;

type ServiceDeps<D> = {
  readonly [K in keyof D]: ServiceDefinition<ServiceImplementation<D[K]>>;
};

type ResolvedDeps<D> = {
  readonly [K in keyof D]: ServiceImplementation<D[K]>;
};

type ResolvedOptDeps<O> = {
  readonly [K in keyof O]: ServiceImplementation<O[K]> | undefined;
};

/**
 * Minimal execution-scoped cleanup handle shared by `BootContext` and `MountContext`.
 * Extensible services can accept `DisposeScope` so static and dynamic plugins can register
 * capabilities with automatic LIFO cleanup on unmount, shutdown, or failed boot/mount rollback.
 */
export interface DisposeScope {
  /** Identifier of the owning plugin. */
  readonly id: string;

  /**
   * Registers a synchronous cleanup callback executed in LIFO order when the owning scope tears down.
   *
   * @throws {Error} When the scope has been revoked.
   */
  onDispose(hook: () => void): void;
}

/**
 * Execution-scoped handle passed to static `provide` (`create`) and `run` (`execute`) callbacks.
 * Static dependencies are declared upfront via `deps` / `optDeps` and exposed as frozen readonly
 * snapshots on `ctx.deps` and `ctx.optDeps`; `onDispose` is revoked once the owning callback settles.
 */
export interface BootContext<
  TDeps = EmptyDeps,
  TOptDeps = EmptyDeps,
> extends DisposeScope {
  /** Resolved required static services declared via `deps` (frozen). */
  readonly deps: TDeps;

  /** Resolved optional static services declared via `optDeps` (`undefined` if not provided; frozen). */
  readonly optDeps: TOptDeps;

  /**
   * Registers a teardown callback executed on shutdown or failed boot rollback.
   * Runs in strict reverse topological order across boot units and LIFO order within each unit,
   * ensuring downstream resources dispose before upstream dependencies.
   *
   * @throws {Error} When `ctx` has been revoked.
   */
  onDispose(hook: () => void | Promise<void>): void;
}

/**
 * Synchronous registration handle passed to a static plugin's `register` callback.
 * Collects declarative singleton service providers and boot tasks before static graph validation
 * and topological async execution begin; revoked once `register` returns.
 * Returning a thenable from `register` is rejected at runtime.
 */
export interface BootRegisterContext {
  /** Identifier of the static plugin being registered. */
  readonly id: string;

  /**
   * Registers the sole provider for a service definition (addressed by `service` object reference,
   * with `service.id` validated for uniqueness at boot).
   *
   * @throws {Error} When called after `register` returns or when `service` or `service.id` is already registered.
   */
  provide<
    T,
    D extends ServiceDeps<D> = EmptyDeps,
    O extends ServiceDeps<O> = EmptyDeps,
  >(
    service: ServiceDefinition<T>,
    spec: {
      readonly deps?: D;
      readonly optDeps?: O;
      readonly create: (
        ctx: BootContext<ResolvedDeps<NoInfer<D>>, ResolvedOptDeps<NoInfer<O>>>,
      ) => NoInfer<T> | Promise<NoInfer<T>>;
    },
  ): void;

  /**
   * Registers a named boot-time task that consumes static services without publishing a new service.
   * Participates in static dependency validation, topological ordering, and reverse-order disposal.
   * `name` must be a non-empty string without leading or trailing whitespace and unique within the plugin.
   *
   * @throws {Error} When called after `register` returns, `name` is invalid or duplicated within the plugin, or `spec` is invalid.
   */
  run<
    D extends ServiceDeps<D> = EmptyDeps,
    O extends ServiceDeps<O> = EmptyDeps,
  >(
    name: string,
    spec: {
      readonly deps?: D;
      readonly optDeps?: O;
      readonly execute: (
        ctx: BootContext<ResolvedDeps<NoInfer<D>>, ResolvedOptDeps<NoInfer<O>>>,
      ) => void | Promise<void>;
    },
  ): void;
}

/**
 * Synchronous mount-scoped capability handle passed to a dynamic plugin's `mount` callback.
 * All static services are already resolved and the service registry is frozen before any dynamic plugin mounts,
 * so reads are synchronous. Dynamic plugins register capabilities directly on services and bind cleanup via `onDispose`.
 * Revoked once `mount` returns. Returning a thenable from `mount` or a dynamic `onDispose` callback is rejected at runtime.
 */
export interface MountContext extends DisposeScope {
  /** Identifier of the dynamic plugin being mounted. */
  readonly id: string;

  /**
   * Reads the resolved service instance from the frozen service registry by `ServiceDefinition` object reference.
   *
   * @throws {Error} When no implementation was provided for `service` or `ctx` has been revoked.
   */
  use<T>(service: ServiceDefinition<T>): T;

  /**
   * Reads the resolved service instance from the frozen service registry by `ServiceDefinition` object reference,
   * or `undefined` if none was provided.
   *
   * @throws {Error} When `ctx` has been revoked.
   */
  tryUse<T>(service: ServiceDefinition<T>): T | undefined;

  /**
   * Registers a synchronous cleanup callback executed in LIFO order on unmount or failed mount rollback.
   * Returning a thenable from `hook` is rejected at runtime.
   *
   * @throws {Error} When called after `mount` returns.
   */
  onDispose(hook: () => void): void;
}
