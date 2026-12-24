import { environmentService } from "@escyezi/half";
import { defineExtension } from "@escyezi/zero";
import { registerCommand, statsService } from "../../sdk.ts";

export default defineExtension((ctx) => {
  const { root } = ctx.use(environmentService);
  const stats = ctx.tryUse(statsService);
  registerCommand(ctx, {
    name: "about",
    description: "显示应用目录和统计状态",
    run: () =>
      `Half example  ${root}\n${stats ? `已执行 ${stats.total()} 条命令` : "统计已关闭"}`,
  });
});
