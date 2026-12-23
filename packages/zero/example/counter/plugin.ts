import type { Registrar } from "@escyezi/zero";
import { commands } from "../commands.ts";

/** Each registration owns an independent counter. */
export default function register(r: Registrar) {
  let count = 0;
  r.ext((ctx) => commands.register(ctx, "ping", () => String(++count)));
}
