# `@escyezi/zero` Layer 2 — 零依赖通用组合原语（预留层）

Layer 2 位于 `@escyezi/zero` 包内，承载构建在 Layer 0 与 Layer 1 公开 API 之上的**零外部依赖、纯内存通用基础组件**（例如基于 `DisposeScope` 的扩展注册表、多阶段应用开闸生命周期、后台任务托管、插件控制面辅助等），并由包根 `src/index.ts` 统一对外重导出（包外消费方无需关心内部层次划分）。

## 分层与封装约束（由 Sheriff 强制校验）

1. **严格零外部依赖**：仅允许使用标准 JS / Web API 与包内相对路径导入，禁止引入任何第三方包及 `node:*` / `bun:*`。
2. **仅消费下层公开门面**：Layer 2 只能从 `../layer0/index.ts` 与 `../layer1/index.ts` 导入符号，禁止深导 `layer0` / `layer1` 的内部私有文件（如 `../layer1/registry.ts`、`../layer1/errors.ts` 等）。
3. **禁止反向依赖**：`layer0`（`noDependencies`）与 `layer1`（仅依赖 `layer:0`）绝不允许导入 `layer2`。
4. **子模块封装约定**：后续在 `src/layer2/` 下新增独立通用工具时，按子目录 + `index.ts`（如 `src/layer2/scoped/index.ts`）组织，并由 `src/layer2/index.ts` 汇总重导出，由 Sheriff 自动维持模块间封装边界。
