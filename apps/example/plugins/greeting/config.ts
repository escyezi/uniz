import { defineConfig } from "@escyezi/half";
import * as v from "valibot";

export default defineConfig(
  "greeting",
  v.object({
    prefix: v.optional(v.string(), "你好"),
    guest: v.optional(v.string(), "世界"),
  }),
);
