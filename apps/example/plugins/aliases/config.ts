import { defineConfig } from "@escyezi/half";
import * as v from "valibot";

export default defineConfig("aliases", v.record(v.string(), v.string()));
