import { defineService, type Registrar } from "@escyezi/zero";
import { commands } from "../commands.ts";

const greeting = defineService<string>("greeting");

/** Installs the registry, a task-owned command and an extension-owned command. */
export default function register(r: Registrar) {
  commands.attach(r);
  r.service(greeting, { create: () => "你好" });

  r.task("help", {
    deps: { commands: commands.service },
    execute(ctx) {
      const registry = ctx.deps.commands;
      registry.register(ctx, "help", () => registry.keys().join(","));
    },
  });

  r.ext((ctx) => {
    const text = ctx.use(greeting);
    commands.register(ctx, "hello", () => text);
  });
}
