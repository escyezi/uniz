import { createInterface, type Interface } from "node:readline";
import { loggerService, requestStopService } from "@escyezi/half";
import type { Registrar } from "@escyezi/zero";
import { commands, dispatchService } from "../../sdk.ts";

/** Opens stdin after all extensions mount, then drains the current command on stop. */
export default function register(r: Registrar) {
  r.task("stdin", {
    deps: {
      dispatch: dispatchService,
      registry: commands.service,
      logger: loggerService,
      requestStop: requestStopService,
    },
    execute(ctx) {
      const { dispatch, registry, logger, requestStop } = ctx.deps;
      let input: Interface | undefined;
      let reading: Promise<void> | undefined;
      let stopping = false;

      registry.register(ctx, {
        name: "exit",
        description: "关闭应用",
        run() {
          requestStop();
          return "再见！";
        },
      });

      async function read(lines: Interface) {
        for await (const line of lines) {
          if (stopping) break;
          if (!line.trim()) continue;
          try {
            logger.info(await dispatch(line));
          } catch (error) {
            logger.error("命令执行失败", error);
          }
        }
      }

      ctx.onStart(() => {
        input = createInterface({ input: process.stdin, terminal: false });
        reading = read(input)
          .catch((error) => logger.error("读取输入失败", error))
          .finally(requestStop);
        const hint = registry.has("help") ? "输入 help 查看命令，" : "";
        logger.info(`Half example 已启动，${hint}输入 exit 退出。`);
      });
      ctx.onStop(async () => {
        stopping = true;
        input?.close();
        await reading;
        logger.info("Half example 已停止。");
      });
    },
  });
}
