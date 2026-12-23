import type { MountContext, PluginRegister } from "../../layer0/index.ts";

/**
 * Creates a plugin entry that declares one synchronous extension.
 * The Host calls `setup` once per mount with a fresh scope.
 *
 * @throws {TypeError} When `setup` is not a function.
 */
export function defineExtension(
  setup: (ctx: MountContext) => void,
): PluginRegister {
  if (typeof setup !== "function") {
    throw new TypeError("defineExtension(): setup must be a function.");
  }
  return (r) => r.ext(setup);
}
