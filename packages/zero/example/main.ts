import { createHost, type PluginDefinition } from "@escyezi/zero";
import { commands } from "./commands.ts";
import coreManifest from "./core/manifest.json" with { type: "json" };
import registerCore from "./core/plugin.ts";
import counterManifest from "./counter/manifest.json" with { type: "json" };
import registerCounter from "./counter/plugin.ts";

const core: PluginDefinition = { id: coreManifest.id, register: registerCore };
const counter: PluginDefinition = {
  id: counterManifest.id,
  register: registerCounter,
};
const host = createHost();
await host.boot([core, counter]);

try {
  await host.start();
  const registry = host.use(commands.service);
  console.log(registry.require("help")());
  console.log(registry.require("hello")());
  console.log(
    registry.ownerOf("ping"),
    registry.require("ping")(),
    registry.require("ping")(),
  );

  host.unmount(counter.id);
  console.log(registry.require("help")());

  console.log("重复卸载结果", host.unmount(counter.id));
  host.mount(counter);
  console.log(counter.id, registry.require("ping")());
} finally {
  await host.shutdown();
}
