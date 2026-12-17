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
  createEventBus,
  type EventBus,
  type EventListener,
  type EventName,
} from "./event_bus.ts";

/**
 * Stateless single-token declarative blueprint for a static typed event bus service.
 * Each `Host` that calls `attach(boot)` gets its own isolated `EventBus` instance.
 */
export interface EventBusDefinition<Events extends object> {
  readonly id: string;
  readonly service: ServiceDefinition<EventBus<Events>>;
  /**
   * Registers this event bus's static service provider inside a static plugin's `register(boot)`.
   *
   * @throws {TypeError} When `boot` is not a valid `BootRegisterContext`.
   * @throws {ZeroError} When `boot` is revoked or the service is already registered.
   */
  attach(boot: BootRegisterContext): void;
  /**
   * Convenience helper for dynamic plugins: resolves the event bus from `ctx` and subscribes `listener` to `event`.
   * Static plugins subscribe via native `boot.run` / `boot.provide` + `deps`.
   *
   * @throws {TypeError} When `ctx`, `event`, or `listener` is invalid.
   * @throws {ZeroError} When `ctx` is revoked or this event bus service was not attached.
   */
  on<K extends EventName<Events>>(
    ctx: MountContext,
    event: K,
    listener: EventListener<Events[K]>,
  ): void;
  /**
   * Convenience helper for dynamic plugins: resolves this event bus from `ctx`.
   *
   * @throws {TypeError} When `ctx` is not a valid `MountContext`.
   * @throws {ZeroError} When `ctx` is revoked or this event bus service was not attached.
   */
  use(ctx: MountContext): EventBus<Events>;
}

/**
 * Defines a stateless, single-token static typed event bus service backed by `createEventBus`.
 *
 * @throws {TypeError} When `id` is not a non-empty trimmed string.
 */
export function defineEventBus<Events extends object>(
  id: string,
): EventBusDefinition<Events> {
  const validatedId = validateTrimmedString(id, "id", "defineEventBus()");
  const service = defineService<EventBus<Events>>(validatedId);

  return Object.freeze({
    id: validatedId,
    service,
    attach(boot: BootRegisterContext): void {
      provideService(
        boot,
        service,
        () => createEventBus<Events>(),
        `EventBus("${validatedId}").attach()`,
      );
    },
    on<K extends EventName<Events>>(
      ctx: MountContext,
      event: K,
      listener: EventListener<Events[K]>,
    ): void {
      readFromMount(ctx, service, `EventBus("${validatedId}").on()`).on(
        ctx,
        event,
        listener,
      );
    },
    use(ctx: MountContext): EventBus<Events> {
      return readFromMount(ctx, service, `EventBus("${validatedId}").use()`);
    },
  });
}
