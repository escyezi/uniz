import { loggerService } from "@escyezi/half";
import type { Registrar } from "@escyezi/zero";
import { commands, dispatchService, events, filters } from "../../sdk.ts";

/** Owns routing. All input and command implementations live in other plugins. */
export default function register(r: Registrar) {
  commands.attach(r);
  filters.attach(r);
  events.attach(r);
  r.service(dispatchService, {
    deps: {
      registry: commands.service,
      pipeline: filters.service,
      bus: events.service,
      logger: loggerService,
    },
    create({ deps: { registry, pipeline, bus, logger } }) {
      return (line) => {
        const [name, ...args] = line.trim().split(/\s+/);
        return pipeline.execute(
          { name, argument: args.join(" ") },
          async (input) => {
            const command = registry.get(input.name);
            if (!command) return `未知命令 ${input.name}`;
            const reply = await command.run(input.argument);
            await bus.emit("executed", command.name, {
              onError: ({ error }) => logger.error("命令监听器失败", error),
            });
            return reply;
          },
        );
      };
    },
  });
}
