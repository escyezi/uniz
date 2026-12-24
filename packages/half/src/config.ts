import { resolve } from "node:path";
import {
  type AnyServiceDefinition,
  defineService,
  type PluginRegister,
  type ServiceDefinition,
} from "@escyezi/zero";
import * as v from "valibot";
import type { Environment } from "./services.ts";

type Config = Readonly<Record<string, unknown>>;
type Snapshot<T> = { readonly [K in keyof T]: Snapshot<T[K]> };

/** Returns the raw configuration once per run, before plugin selection. */
export type ConfigLoader = (
  environment: Environment,
) => Config | Promise<Config>;

/** Validated sections indexed by declaration path, excluding undeclared data. */
export const configService = defineService<Config>("half:config");

/** A plugin's independent configuration module, loaded before its entry. */
export interface ConfigDefinition {
  readonly path: string;
  readonly schema: v.GenericSchema;
  readonly service: AnyServiceDefinition;
}

/**
 * Declares one TOML section. Use the returned service in deps or ctx.use().
 * Missing sections are parsed as empty tables so schema defaults apply.
 * @throws {TypeError} For an empty or malformed path.
 */
export function defineConfig<T>(
  path: string,
  schema: v.GenericSchema<unknown, T>,
) {
  if (path.split(".").some((key) => !key || key.trim() !== key)) {
    throw new TypeError("Expected a dot-separated configuration path");
  }
  return Object.freeze({
    path,
    schema,
    service: defineService<Snapshot<T>>(`half:config:${path}`),
  }) satisfies ConfigDefinition;
}

export const loadToml: ConfigLoader = async ({ root, env }) => {
  const file = resolve(root, env.CONFIG_FILE?.trim() || "config.toml");
  const source = await Bun.file(file).text();
  try {
    return Bun.TOML.parse(source) as Config;
  } catch {
    // Bun's parse diagnostic includes the source line, which may contain a secret.
    throw new Error(`Invalid TOML in ${file}`);
  }
};

function isTable(value: unknown): value is Config {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

export function pluginSwitches(raw: Config): Map<string, boolean> {
  if (!isTable(raw)) throw new Error("Expected a configuration table");
  const switches = new Map<string, boolean>();
  if (!Object.hasOwn(raw, "plugins")) return switches;
  if (!isTable(raw.plugins)) throw new Error("Expected a [plugins] table");
  for (const [name, value] of Object.entries(raw.plugins)) {
    if (typeof value !== "boolean") {
      throw new Error(`plugins.${name} must be a boolean`);
    }
    switches.set(name, value);
  }
  return switches;
}

function section(raw: Config, path: string): unknown {
  let value: unknown = raw;
  for (const key of path.split(".")) {
    if (!isTable(value)) throw new Error(`Expected a table containing ${path}`);
    if (!Object.hasOwn(value, key)) return {};
    value = value[key];
  }
  return value;
}

// Copy before freezing so a custom loader or schema default retains its own data.
function snapshot(value: unknown): unknown {
  if (Array.isArray(value)) return Object.freeze(value.map(snapshot));
  if (isTable(value)) {
    return Object.freeze(
      Object.fromEntries(
        Object.entries(value).map(([key, child]) => [key, snapshot(child)]),
      ),
    );
  }
  if (
    value !== null &&
    (typeof value === "object" || typeof value === "function")
  ) {
    throw new Error("Configuration must contain plain data");
  }
  return value;
}

export function prepareConfig(
  raw: Config,
  definitions: readonly ConfigDefinition[],
): PluginRegister {
  const sections = new Map<string, unknown>();
  for (const { path, schema } of definitions) {
    if (sections.has(path)) {
      throw new Error(`Duplicate configuration path "${path}"`);
    }
    const input = section(raw, path);
    let result;
    try {
      result = v.safeParse(schema, input, { abortEarly: true });
    } catch {
      // Custom transforms may throw arbitrary errors containing the input.
      throw new Error(`Configuration schema threw while validating ${path}`);
    }
    if (!result.success) {
      // Never interpolate the received value or Valibot's full issue message.
      const issue = result.issues[0];
      const field = [path, v.getDotPath(issue)].filter(Boolean).join(".");
      throw new Error(`${field} expected ${issue.expected ?? issue.type}`);
    }
    sections.set(path, snapshot(result.output));
  }
  const config = Object.freeze(Object.fromEntries(sections));
  return (r) => {
    r.service(configService, { create: () => config });
    for (const { path, service } of definitions) {
      // Only the loader erases the individual output types; each value was parsed by its own schema.
      r.service(service as ServiceDefinition<unknown>, {
        create: () => config[path],
      });
    }
  };
}
