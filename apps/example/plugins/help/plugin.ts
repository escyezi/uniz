import { defineExtension } from "@escyezi/zero";
import { commands, registerCommand } from "../../sdk.ts";

export default defineExtension((ctx) => {
  const registry = commands.use(ctx);
  registerCommand(ctx, {
    name: "help",
    description: "列出命令，或用 help <命令> 查看提供插件",
    run(name) {
      if (name) {
        const command = registry.get(name);
        return command
          ? `${name} [${registry.ownerOf(name)}]  ${command.description}`
          : `未知命令 ${name}`;
      }
      return registry
        .keys()
        .toSorted()
        .map((key) => `${key.padEnd(8)}${registry.require(key).description}`)
        .join("\n");
    },
  });
});
