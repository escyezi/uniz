import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { PluginDefinition, PluginRegister } from "@escyezi/zero";
import type { ConfigDefinition } from "./config.ts";
import type { Environment, Logger } from "./services.ts";

/** Discovery reads only metadata. Both loaders are lazy, including configuration. */
export interface PluginCandidate {
  readonly id: string;
  readonly origin: string;
  readonly load: () => PluginRegister | Promise<PluginRegister>;
  readonly loadConfig?: () => ConfigDefinition | Promise<ConfigDefinition>;
}

/** Sources are visited in order and may return in-memory or filesystem entries. */
export type PluginSource = (
  environment: Environment,
) => readonly PluginCandidate[] | Promise<readonly PluginCandidate[]>;

/**
 * Discovers direct subdirectories in lexical order, relative to the application root.
 * @throws {Error} When the source cannot read a directory, manifest or enabled module.
 */
export function directorySource(directory: string): PluginSource {
  return async ({ root }) => {
    const base = resolve(root, directory);
    const entries = await readdir(base, { withFileTypes: true });
    const folders = entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .sort();
    const candidates: PluginCandidate[] = [];
    for (const folder of folders) {
      const origin = join(base, folder);
      const manifest = join(origin, "manifest.json");
      const text = await Bun.file(manifest).text();
      let meta;
      try {
        meta = JSON.parse(text);
      } catch {
        throw new Error(`Invalid JSON in ${manifest}`);
      }
      const config = join(origin, "config.ts");
      const entry = join(origin, "plugin.ts");
      candidates.push({
        id: meta?.id,
        origin,
        loadConfig: (await Bun.file(config).exists())
          ? async () => (await import(pathToFileURL(config).href)).default
          : undefined,
        load: async () => (await import(pathToFileURL(entry).href)).default,
      });
    }
    return candidates;
  };
}

export async function discover(
  sources: readonly PluginSource[],
  environment: Environment,
  switches: ReadonlyMap<string, boolean>,
  logger: Logger,
  reserved: readonly string[],
): Promise<PluginCandidate[]> {
  const candidates = new Map<string, PluginCandidate>();
  for (const source of sources) {
    for (const candidate of await source(environment)) {
      const { id, origin } = candidate;
      if (typeof id !== "string" || !id || id.trim() !== id) {
        throw new Error(`Invalid plugin id at ${origin}`);
      }
      const previous = reserved.includes(id)
        ? "Half"
        : candidates.get(id)?.origin;
      if (previous !== undefined) {
        throw new Error(
          `Duplicate plugin "${id}" at ${previous} and ${origin}`,
        );
      }
      candidates.set(id, candidate);
    }
  }
  for (const id of switches.keys()) {
    if (!candidates.has(id)) logger.warn("Ignoring unknown plugin", { id });
  }
  return [...candidates.values()].filter(
    ({ id }) => switches.get(id) !== false,
  );
}

export async function loadConfigs(plugins: readonly PluginCandidate[]) {
  const configs: ConfigDefinition[] = [];
  for (const { origin, loadConfig } of plugins) {
    if (!loadConfig) continue;
    const config = await loadConfig();
    if (!config?.schema || !config.service || typeof config.path !== "string") {
      throw new Error(
        `Expected a default defineConfig export from ${origin}/config.ts`,
      );
    }
    configs.push(config);
  }
  return configs;
}

export async function loadPlugins(plugins: readonly PluginCandidate[]) {
  const definitions: PluginDefinition[] = [];
  for (const { id, origin, load } of plugins) {
    const register = await load();
    if (typeof register !== "function") {
      throw new Error(
        `Expected a default register function from ${origin}/plugin.ts`,
      );
    }
    definitions.push({ id, register });
  }
  return definitions;
}
