import { defineExtension } from "@escyezi/zero";
import { commands, filters, registerCommand } from "../../sdk.ts";
import config from "./config.ts";

export default defineExtension((ctx) => {
  const aliases = new Map(Object.entries(ctx.use(config.service)));
  const registry = commands.use(ctx);
  filters.add(ctx, (input, next) =>
    next({ ...input, name: aliases.get(input.name) ?? input.name }),
  );
  registerCommand(ctx, {
    name: "aliases",
    description: "查看可用的命令别名",
    run() {
      const active = [...aliases]
        .filter(([, name]) => registry.has(name))
        .map(([alias, name]) => `${alias} → ${name}`);
      return active.join("\n") || "没有可用的别名";
    },
  });
});
