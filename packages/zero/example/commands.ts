import { defineKeyedRegistry } from "@escyezi/zero";

export const commands = defineKeyedRegistry<string, () => string>("commands");
