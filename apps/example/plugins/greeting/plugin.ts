import { defineExtension } from "@escyezi/zero";
import { registerCommand } from "../../sdk.ts";
import config from "./config.ts";

export default defineExtension((ctx) => {
  const { prefix, guest } = ctx.use(config.service);
  registerCommand(ctx, {
    name: "hello",
    description: "向指定的人问好",
    run: (name) => `${prefix}，${name || guest}！`,
  });
});
