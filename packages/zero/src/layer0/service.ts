declare const SERVICE: unique symbol;
type Invariant<T> = (value: T) => T;

/** Type-erased service definition shape for registries. */
export interface AnyServiceDefinition {
  readonly id: string;
}

/**
 * Typed singleton service definition addressed by object reference at runtime
 * (provided by at most one static plugin during boot, with the service registry frozen after boot).
 * `id` is validated for non-empty uniqueness at boot for diagnostics; `T` is enforced at compile time via a phantom field.
 */
export interface ServiceDefinition<T> extends AnyServiceDefinition {
  readonly [SERVICE]: Invariant<T>;
}

/** Extracts the implementation type `T` from a `ServiceDefinition<T>`. */
export type ServiceImplementation<SD> =
  SD extends ServiceDefinition<infer T> ? T : never;

/**
 * Defines a static singleton service addressed by object reference at runtime
 * (provided by at most one static plugin during boot, with the service registry frozen after boot).
 * Each call produces a distinct frozen token; `id` is used for uniqueness validation and diagnostics.
 */
export function defineService<T>(id: string): ServiceDefinition<T> {
  return Object.freeze({ id }) as ServiceDefinition<T>;
}
