import type {
  Registrar,
  MountContext,
  ServiceDefinition,
} from "../../layer0/index.ts";

/**
 * Validates `r` in a single read of `r.service` and registers a stateless service provider.
 *
 * @throws {TypeError} When `r` is not a non-null object or `r.service` is not a function.
 */
export function provideService<T>(
  r: unknown,
  service: ServiceDefinition<T>,
  create: () => T,
  context: string,
): void {
  if (typeof r !== "object" || r === null) {
    throw new TypeError(`${context}: r must be a non-null object.`);
  }
  const declare = (r as Record<string, unknown>)["service"];
  if (typeof declare !== "function") {
    throw new TypeError(`${context}: r.service must be a function.`);
  }
  (
    declare as (
      this: Registrar,
      svc: ServiceDefinition<T>,
      spec: { readonly create: () => T },
    ) => void
  ).call(r as Registrar, service, { create });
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
