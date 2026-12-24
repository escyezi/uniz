import {
  defineEventBus,
  defineKeyedRegistry,
  definePipeline,
  defineService,
  type MountContext,
} from "@escyezi/zero";

/** A single named command. The rest of the line is passed through as one argument. */
export interface Command {
  readonly name: string;
  readonly description: string;
  run(argument: string): string | Promise<string>;
}

export const commands = defineKeyedRegistry<string, Command>(
  "example:commands",
  {
    keyOf: (command) => command.name,
  },
);
export const filters = definePipeline<
  { name: string; argument: string },
  string
>("example:filters");
export const events = defineEventBus<{ executed: string }>("example:events");
export const dispatchService =
  defineService<(line: string) => Promise<string>>("example:dispatch");
export const statsService = defineService<{ total(): number }>("example:stats");

/**
 * Contributes a command until the extension unmounts.
 * @throws {Error} If the name is taken or the registry is unavailable.
 */
export function registerCommand(ctx: MountContext, command: Command) {
  commands.register(ctx, command);
}
