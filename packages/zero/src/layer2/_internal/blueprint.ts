import type {
  BootRegisterContext,
  MountContext,
  ServiceDefinition,
} from "../../layer0/index.ts";

/**
 * Validates `boot` in a single read of `boot.provide` and registers a stateless static service provider.
 *
 * @throws {TypeError} When `boot` is not a non-null object or `boot.provide` is not a function.
 */
export function provideService<T>(
  boot: unknown,
  service: ServiceDefinition<T>,
  create: () => T,
  context: string,
): void {
  if (typeof boot !== "object" || boot === null) {
    throw new TypeError(`${context}: boot must be a non-null object.`);
  }
  const provide = (boot as Record<string, unknown>)["provide"];
  if (typeof provide !== "function") {
    throw new TypeError(`${context}: boot.provide must be a function.`);
  }
  (
    provide as (
      this: BootRegisterContext,
      svc: ServiceDefinition<T>,
      spec: { readonly create: () => T },
    ) => void
  ).call(boot as BootRegisterContext, service, { create });
}

/**
 * Validates `ctx` in a single read of `ctx.use` and resolves `service` from the frozen registry.
 *
 * @throws {TypeError} When `ctx` is not a non-null object or `ctx.use` is not a function.
 */
export function readFromMount<T>(
  ctx: unknown,
  service: ServiceDefinition<T>,
  context: string,
): T {
  if (typeof ctx !== "object" || ctx === null) {
    throw new TypeError(`${context}: ctx must be a non-null object.`);
  }
  const useFn = (ctx as Record<string, unknown>)["use"];
  if (typeof useFn !== "function") {
    throw new TypeError(`${context}: ctx.use must be a function.`);
  }
  return (useFn as (this: MountContext, svc: ServiceDefinition<T>) => T).call(
    ctx as MountContext,
    service,
  );
}
