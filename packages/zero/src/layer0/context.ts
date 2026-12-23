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
 * Extensible services can accept `DisposeScope` so boot units and extensions can register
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
 * Async or sync runtime lifecycle callback registered via `BootContext.onStart` or `BootContext.onStop`.
 * Receives an `AbortSignal` that aborts when startup is cancelled/interrupted by `host.shutdown()`
 * or when a caller supplies a cancellation/timeout signal to `host.start({ signal })` / `host.shutdown({ signal })`.
 */
export type LifecycleHook = (signal: AbortSignal) => void | Promise<void>;

/**
 * Execution-scoped handle passed to `service` (`create`) and `task` (`execute`) callbacks.
 * Static dependencies are declared upfront via `deps` / `optDeps` and exposed as frozen readonly
 * snapshots on `ctx.deps` and `ctx.optDeps`.
 *
 * Host lifecycle forms three nested layers:
 * 1. Outer (`boot` <-> `onDispose`): resource creation/teardown & `DisposeScope` registrations.
 * 2. Middle (`mount` <-> extension `onDispose`): synchronous extension hot-plugging.
 * 3. Inner (`onStart` <-> `onStop`): active runtime activation (ingress/workers) & graceful draining.
 *
 * All hook registration methods (`onStart`, `onStop`, `onDispose`) are revoked once the owning
 * `create` / `execute` callback settles.
 */
export interface BootContext<
  TDeps = EmptyDeps,
  TOptDeps = EmptyDeps,
> extends DisposeScope {
  /** Resolved required services declared via `deps` (frozen). */
  readonly deps: TDeps;

  /** Resolved optional services declared via `optDeps` (`undefined` if not provided; frozen). */
  readonly optDeps: TOptDeps;

  /**
   * Registers an activation callback executed during `host.start()`, **after** `boot()`
   * and initial extension mounting have completed.
   *
   * Runs sequentially in topological order across boot units and FIFO order within each unit.
   *
   * Use `onStart` for opening external ingress (HTTP/WebSocket/bot listeners), starting background
   * schedulers/workers, or activating runtime loops that require extensions to be mounted first.
   * Pair active runtime shutdown with `onStop` (not `onDispose`).
   *
   * @throws {Error} When `ctx` has been revoked or `hook` is not a function.
   */
  onStart(hook: LifecycleHook): void;

  /**
   * Registers a graceful stop/drain callback executed during `host.shutdown()` (or `host.start()`
   * failure rollback), **only if `host.start()` was entered** for this unit.
   *
   * Runs sequentially in strict reverse topological order across entered boot units and LIFO order
   * within each unit — **before** extensions unmount and **before** `onDispose` runs.
   *
   * Use `onStop` to close ingress, stop producing new work, and drain in-flight requests/tasks while
   * extensions (commands, tools, pipelines, event listeners) and foundational resources
   * (databases, stores) are still alive (capture service references during `boot`/`mount` rather than
   * calling `host.use()` per request, since `host.use()` rejects once `"shutting_down"` begins).
   *
   * Because `onStop` also executes when this unit's own `onStart` fails or is aborted mid-way,
   * hooks should tolerate partially initialized state (e.g. guard handles before closing).
   * An already-aborted `signal` passed to `host.shutdown({ signal })` never skips `onStop`; it only
   * informs the hook to finish immediately without waiting for slow draining.
   *
   * **Difference from `onDispose`**:
   * - `onStop` runs **before** extension unmount and does **not** run on `boot()` failure rollback
   *   or when `host.shutdown()` is called from `"booted"` without `host.start()`.
   * - Do **not** release foundational resources created in `create()`/`execute()` (such as DB pools
   *   or file handles) in `onStop`; release those in `onDispose` instead to avoid leaks when `boot()`
   *   rolls back or `start()` is never called.
   *
   * @throws {Error} When `ctx` has been revoked or `hook` is not a function.
   */
  onStop(hook: LifecycleHook): void;

  /**
   * Registers a resource teardown callback executed on failed `boot()` rollback or during
   * the **final stage** of `host.shutdown()`, **after** all `onStop` hooks complete and all
   * extensions have been unmounted.
   *
   * Runs sequentially in strict reverse topological order across boot units and LIFO order within
   * each unit, ensuring downstream resources dispose before upstream dependencies.
   *
   * Use `onDispose` for releasing foundational resources opened during `create()`/`execute()`
   * (database pools, storage engines, file handles) and for `DisposeScope`-based unit registrations
   * (`ScopedMap`, `ScopedList`, `Pipeline`, `EventBus`).
   *
   * **Difference from `onStop`**:
   * - `onDispose` runs **after** extensions are already unmounted, and **always** runs on
   *   `boot()` rollback or `shutdown()` from `"booted"` even if `host.start()` was never called.
   * - Do **not** put active ingress shutdown or in-flight request draining that depends on mounted
   *   extensions in `onDispose`; use `onStop` instead.
   *
   * @throws {Error} When `ctx` has been revoked or `hook` is not a function.
   */
  onDispose(hook: () => void | Promise<void>): void;
}

/**
 * Synchronous declaration scope passed to a plugin's `register` callback.
 * Collects service providers, tasks and extension callbacks before graph validation
 * and topological async execution begin; revoked once `register` returns.
 * Returning a thenable from `register` is rejected at runtime.
 */
export interface Registrar {
  /** Identifier of the plugin being registered. */
  readonly id: string;

  /**
   * Registers the sole provider for a service definition (addressed by `service` object reference,
   * with `service.id` validated for uniqueness at boot).
   *
   * @throws {Error} When called after `register` returns or when `service` or `service.id` is already registered.
   */
  service<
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
   * Registers a named boot-time task that consumes services without publishing a new service.
   * Participates in dependency validation, topological ordering, and reverse-order disposal.
   * `name` must be a non-empty string without leading or trailing whitespace and unique within the plugin.
   *
   * @throws {Error} When called after `register` returns, `name` is invalid or duplicated within the plugin, or `spec` is invalid.
   */
  task<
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

  /**
   * Registers a synchronous extension to run after all service bindings freeze.
   * @throws {Error} When called after `register` returns or with a non-function.
   */
  ext(hook: (ctx: MountContext) => void): void;
}

/**
 * Synchronous mount-scoped capability handle passed to one `ext` callback.
 * All services are already resolved and the service registry is frozen before any extension mounts,
 * so reads are synchronous. Extensions register capabilities directly on services and bind cleanup via `onDispose`.
 * Revoked once the callback returns. Returning a thenable from `ext` or an extension `onDispose` callback is rejected at runtime.
 */
export interface MountContext extends DisposeScope {
  /** Identifier of the owning plugin. */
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
   * @throws {Error} When called after the `ext` callback returns.
   */
  onDispose(hook: () => void): void;
}
