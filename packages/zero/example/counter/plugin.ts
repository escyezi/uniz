import { defineExtension } from "@escyezi/zero";
import { commands } from "../commands.ts";

/** Each mount owns an independent counter. */
export default defineExtension((ctx) => {
  let count = 0;
  commands.register(ctx, "ping", () => String(++count));
});
