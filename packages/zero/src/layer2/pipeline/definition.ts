import {
  type BootRegisterContext,
  defineService,
  type MountContext,
  type ServiceDefinition,
} from "../../layer0/index.ts";
import {
  provideService,
  readFromMount,
  validateTrimmedString,
} from "../_internal/index.ts";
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

/**
 * Defines a stateless, single-token static pipeline service backed by `createPipeline`.
 *
 * @throws {TypeError} When `id` is not a non-empty trimmed string.
 */
export function definePipeline<I, O = I>(id: string): PipelineDefinition<I, O> {
  const validatedId = validateTrimmedString(id, "id", "definePipeline()");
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
