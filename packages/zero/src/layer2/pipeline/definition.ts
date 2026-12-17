import {
  type BootRegisterContext,
  defineService,
  type MountContext,
  type ServiceDefinition,
} from "../../layer0/index.ts";
import {
  createPipeline,
  type Pipeline,
  type PipelineMiddleware,
} from "./pipeline.ts";

/**
 * Stateless single-token declarative blueprint for a static pipeline service.
 * Each `Host` that calls `attach(boot)` gets its own isolated `Pipeline` instance.
 */
export interface PipelineDefinition<I, O = I> {
  readonly id: string;
  readonly service: ServiceDefinition<Pipeline<I, O>>;
  /**
   * Registers this pipeline's static service provider inside a static plugin's `register(boot)`.
   *
   * @throws {TypeError} When `boot` is not a valid `BootRegisterContext`.
   * @throws {ZeroError} When `boot` is revoked or the service is already registered.
   */
  attach(boot: BootRegisterContext): void;
  /**
   * Convenience helper for dynamic plugins: resolves the pipeline from `ctx` and appends `middleware`.
   *
   * @throws {TypeError} When `ctx` is invalid or `middleware` is not a function.
   * @throws {ZeroError} When `ctx` is revoked or this pipeline service was not attached.
   */
  add(ctx: MountContext, middleware: PipelineMiddleware<I, O>): void;
  /**
   * Convenience helper for dynamic plugins: resolves this pipeline from `ctx`.
   *
   * @throws {TypeError} When `ctx` is not a valid `MountContext`.
   * @throws {ZeroError} When `ctx` is revoked or this pipeline service was not attached.
   */
  use(ctx: MountContext): Pipeline<I, O>;
}

function validateId(id: unknown): string {
  if (typeof id !== "string" || id.length === 0 || id.trim() !== id) {
    throw new TypeError(
      "definePipeline(): id must be a non-empty string without leading or trailing whitespace.",
    );
  }
  return id;
}

function provideService<T>(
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

function readFromMount<T>(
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

/**
 * Defines a stateless, single-token static pipeline service backed by `createPipeline`.
 *
 * @throws {TypeError} When `id` is not a non-empty trimmed string.
 */
export function definePipeline<I, O = I>(id: string): PipelineDefinition<I, O> {
  const validatedId = validateId(id);
  const service = defineService<Pipeline<I, O>>(validatedId);

  return Object.freeze({
    id: validatedId,
    service,
    attach(boot: BootRegisterContext): void {
      provideService(
        boot,
        service,
        () => createPipeline<I, O>(),
        `Pipeline("${validatedId}").attach()`,
      );
    },
    add(ctx: MountContext, middleware: PipelineMiddleware<I, O>): void {
      readFromMount(ctx, service, `Pipeline("${validatedId}").add()`).add(
        ctx,
        middleware,
      );
    },
    use(ctx: MountContext): Pipeline<I, O> {
      return readFromMount(ctx, service, `Pipeline("${validatedId}").use()`);
    },
  });
}
