import {
  type Registrar,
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
 * Stateless single-token declarative blueprint for a pipeline service.
 * Each `Host` that calls `attach(r)` gets its own isolated `Pipeline` instance.
 */
export interface PipelineDefinition<I, O = I> {
  readonly id: string;
  readonly service: ServiceDefinition<Pipeline<I, O>>;
  /**
   * Registers this pipeline's service provider inside a plugin's `register(r)`.
   *
   * @throws {TypeError} When `r` is not a valid `Registrar`.
   * @throws {ZeroError} When `r` is revoked or the service is already registered.
   */
  attach(r: Registrar): void;
  /**
   * Convenience helper for extensions: resolves the pipeline from `ctx` and appends `middleware`.
   *
   * @throws {TypeError} When `ctx` is invalid or `middleware` is not a function.
   * @throws {ZeroError} When `ctx` is revoked or this pipeline service was not attached.
   */
  add(ctx: MountContext, middleware: PipelineMiddleware<I, O>): void;
  /**
   * Convenience helper for extensions: resolves this pipeline from `ctx`.
   *
   * @throws {TypeError} When `ctx` is not a valid `MountContext`.
   * @throws {ZeroError} When `ctx` is revoked or this pipeline service was not attached.
   */
  use(ctx: MountContext): Pipeline<I, O>;
}

/**
 * Defines a stateless, single-token pipeline service backed by `createPipeline`.
 *
 * @throws {TypeError} When `id` is not a non-empty trimmed string.
 */
export function definePipeline<I, O = I>(id: string): PipelineDefinition<I, O> {
  const validatedId = validateTrimmedString(id, "id", "definePipeline()");
  const service = defineService<Pipeline<I, O>>(validatedId);

  return Object.freeze({
    id: validatedId,
    service,
    attach(r: Registrar): void {
      provideService(
        r,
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
