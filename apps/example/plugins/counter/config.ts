import { defineConfig } from "@escyezi/half";
import * as v from "valibot";

export default defineConfig(
  "counter",
  v.object({
    start: v.optional(v.pipe(v.number(), v.integer()), 0),
    step: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1)), 1),
  }),
);
