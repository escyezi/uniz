import type {
  MountContext,
  PluginDefinition,
  PluginRegister,
} from "../src/index.ts";

/** Fixture for tests that need a named registration. */
export function testPlugin(
  id: string,
  register: PluginRegister,
): PluginDefinition {
  return { id, register };
}

/** A pure extension contributed by a test plugin. */
export function testExtension(
  id: string,
  callback: (ctx: MountContext) => void,
): PluginDefinition {
  return { id, register: (r) => r.ext(callback) };
}
