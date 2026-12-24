import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { PluginDefinition } from "@escyezi/zero";
import {
  type ConfigLoader,
  loadToml,
  pluginSwitches,
  prepareConfig,
} from "./config.ts";
import {
  directorySource,
  discover,
  loadConfigs,
  loadPlugins,
  type PluginSource,
} from "./plugins.ts";
import {
  type Environment,
  environmentService,
  type Logger,
  loggerService,
  requestStopService,
} from "./services.ts";
import { supervisorPlugin } from "./supervisor.ts";

/** Each override belongs to this application. An empty source list skips discovery. */
export interface ApplicationOptions {
  readonly root?: string;
  readonly logger?: Logger;
  readonly configLoader?: ConfigLoader;
  readonly pluginSources?: readonly PluginSource[];
}

const runtimeId = "half:runtime";

export async function bootstrap(
  options: ApplicationOptions,
  logger: Logger,
  requestStop: () => void,
): Promise<PluginDefinition[]> {
  const root = resolve(options.root ?? dirname(Bun.main));
  const environment: Environment = Object.freeze({
    root,
    dataDir: join(root, "data"),
    env: Object.freeze({ ...process.env }),
  });
  await mkdir(environment.dataDir, { recursive: true });
  const raw = await (options.configLoader ?? loadToml)(environment);
  const enabled = await discover(
    options.pluginSources ?? [directorySource("plugins")],
    environment,
    pluginSwitches(raw),
    logger,
    [runtimeId, supervisorPlugin.id],
  );
  const registerConfig = prepareConfig(raw, await loadConfigs(enabled));
  const runtime: PluginDefinition = {
    id: runtimeId,
    register(r) {
      r.service(environmentService, { create: () => environment });
      r.service(loggerService, { create: () => logger });
      r.service(requestStopService, { create: () => requestStop });
      registerConfig(r);
    },
  };
  return [runtime, supervisorPlugin, ...(await loadPlugins(enabled))];
}
