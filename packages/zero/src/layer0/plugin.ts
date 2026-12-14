import type { BootRegisterContext, MountContext } from "./context.ts";

/** Immutable descriptor of a boot-time static plugin produced by `defineStaticPlugin`. */
export interface StaticPluginDefinition {
  readonly id: string;
  readonly kind: "static";
  readonly register: (ctx: BootRegisterContext) => void;
}

/** Immutable descriptor of a runtime dynamic plugin produced by `defineDynamicPlugin`. */
export interface DynamicPluginDefinition {
  readonly id: string;
  readonly kind: "dynamic";
  readonly mount: (ctx: MountContext) => void;
}

/** Union of static and dynamic plugin definitions. */
export type AnyPluginDefinition =
  StaticPluginDefinition | DynamicPluginDefinition;

/**
 * Defines a boot-time static plugin whose `register` callback synchronously registers
 * declarative singleton service providers and boot tasks.
 */
export function defineStaticPlugin(
  id: string,
  register: (ctx: BootRegisterContext) => void,
): StaticPluginDefinition {
  return Object.freeze({
    id,
    kind: "static" as const,
    register,
  });
}

/**
 * Defines a runtime dynamic plugin whose `mount` callback synchronously reads resolved services,
 * registers dynamic capabilities against them, and registers cleanup hooks.
 */
export function defineDynamicPlugin(
  id: string,
  mount: (ctx: MountContext) => void,
): DynamicPluginDefinition {
  return Object.freeze({
    id,
    kind: "dynamic" as const,
    mount,
  });
}
