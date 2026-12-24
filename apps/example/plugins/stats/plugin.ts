import type { Registrar } from "@escyezi/zero";
import { events, registerCommand, statsService } from "../../sdk.ts";

/** Publishes an optional service and listens for completed commands. */
export default function register(r: Registrar) {
  r.service(statsService, {
    deps: { bus: events.service },
    create(ctx) {
      let total = 0;
      ctx.deps.bus.on(ctx, "executed", () => {
        total++;
      });
      return { total: () => total };
    },
  });
  r.ext((ctx) => {
    const stats = ctx.use(statsService);
    registerCommand(ctx, {
      name: "stats",
      description: "查看此前成功执行的命令数",
      run: () => `已执行 ${stats.total()} 条命令`,
    });
  });
}
