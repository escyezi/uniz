import { defineExtension } from "@escyezi/zero";
import { registerCommand } from "../../sdk.ts";
import config from "./config.ts";

export default defineExtension((ctx) => {
  const { start, step } = ctx.use(config.service);
  let count = start;
  registerCommand(ctx, {
    name: "ping",
    description: `计数增加 ${step}`,
    run() {
      count += step;
      return String(count);
    },
  });
  registerCommand(ctx, {
    name: "reset",
    description: "重置计数",
    run() {
      count = start;
      return String(count);
    },
  });
});
