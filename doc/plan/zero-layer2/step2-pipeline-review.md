# Step 2 Review 记录：`src/layer2/pipeline/` 深度审查

所属总体计划：[README.md](./README.md)  
对应设计计划：[step2-pipeline.md](./step2-pipeline.md)  
审查基线：`feature-zero-layer2` 分支当前暂存态（Step 2 方案 A 实施完成）  
日期：2026-12-18  
状态：已完成（`T-01` ~ `T-04` 与 `D-01` ~ `D-02` 全部收口并验收通过）

---

## 1. 审查范围与基线结论

### 1.1 审查范围
- 生产代码：[packages/zero/src/layer2/pipeline/](../../../packages/zero/src/layer2/pipeline/)（`errors.ts`、`pipeline.ts`、`definition.ts`、`index.ts`）、[packages/zero/src/layer2/index.ts](../../../packages/zero/src/layer2/index.ts)、[packages/zero/src/layer2/README.md](../../../packages/zero/src/layer2/README.md)
- 架构与边界门禁：[packages/zero/package.json](../../../packages/zero/package.json)、[packages/zero/sheriff.config.ts](../../../packages/zero/sheriff.config.ts)、[packages/zero/test/boundary/zero_dependencies_test.ts](../../../packages/zero/test/boundary/zero_dependencies_test.ts)
- 单元测试：[packages/zero/test/layer2/pipeline_test.ts](../../../packages/zero/test/layer2/pipeline_test.ts)
- 设计文档：[doc/plan/zero-layer2/README.md](./README.md)、[doc/plan/zero-layer2/step2-pipeline.md](./step2-pipeline.md)

### 1.2 审查基线与修复后验收对比
| 检查项 | 命令 / 选项 | 审查前基线 | 修复后验收 |
| --- | --- | --- | --- |
| 格式化 / 类型 / 架构 / 环路 Lint / 死代码 | `bun run lint` | 通过（58 files；`fmt` / `bun check` / `sheriff` / `oxlint` 99 rules / `knip-bun` 全绿） | 通过（58 files；`fmt` / `bun check` src 29 & test 58 / `sheriff` / `oxlint` 99 rules / `knip-bun` 全绿） |
| `oxlint` 环路规则配置核验 | `(cd packages/zero && bun x oxlint --import-plugin -D import/no-cycle --deny-warnings --print-config)` | `"import/no-cycle": "deny"` 生效 | `"import/no-cycle": "deny"` 生效 |
| 全量测试套件 | `bun run test` | 通过（158 pass / 23 files，255,601 expect） | 通过（159 pass / 23 files，258,626 expect） |
| Layer 2 覆盖率 | `bun --cwd packages/zero test --coverage test/layer2/scoped_test.ts test/layer2/derived_test.ts test/layer2/pipeline_test.ts` | `src/layer2/**` 全 13 文件 **100.00% Funcs / 100.00% Lines**（40 tests / 3,819 expect） | `src/layer2/**` 全 13 文件 **100.00% Funcs / 100.00% Lines**（41 tests / 6,844 expect） |
| 严格 TS 选项探针 | `(cd packages/zero && bun x tsc --ignoreConfig --noEmit --declaration --strict --exactOptionalPropertyTypes --noUncheckedIndexedAccess --noPropertyAccessFromIndexSignature --isolatedDeclarations --target ESNext --module Preserve --moduleResolution Bundler --allowImportingTsExtensions --verbatimModuleSyntax --lib ESNext,WebWorker src/layer2/index.ts)` | `src/layer2/index.ts` **0 报错** | `src/layer2/index.ts` **0 报错** |

### 1.3 总体结论
Step 2 生产代码质量扎实，未发现 High / Medium / Low 级功能、内存泄漏、类型或架构缺陷：
- **依赖与分层约束**：零外部及 `node:*` / `bun:*` 导入；`pipeline` 仅消费 `layer0/index.ts` 与 `scoped/index.ts` 门面，与 `derived` 零耦合，运行时值依赖图严格无环；
- **纯异步与状态机闭环**：`execute`、`dispatch`、`invokeTerminal` 与 `next` 均无同步抛错路径；4 处 `releaseContinuation()` 与 `nextCalled` / `stepSettled` 状态守卫严格对应，确保进入下游前 `activeEntries` / `activeTerminal` 绝不为 `undefined`，且外层参数、`entry`、`handler`、`currentInput`、`rawResult` 均不被任何闭包捕获；
- **对抗性防御与生命周期**：单次读取 `DisposeScope` / `BootRegisterContext` / `MountContext`、`Promise.prototype.then.call(Promise.resolve(rawResult), ...)` 防止篡改 `.then` 或异常 `constructor` 绕过结算、句柄冻结、解构调用安全、多 `Host` 隔离均满足契约。

本次对抗性审查共定位出 **4 项 Low 级测试覆盖盲点** 与 **2 项 Low 级文档瑕疵**，现已全部按清单补齐并完成终审验收。

---

## 2. 问题与改进清单总览

| 编号 | 级别 | 类别 | 位置 | 摘要 | 状态 |
| --- | --- | --- | --- | --- | --- |
| **T-01** | **Low** | 测试盲点 | [pipeline_test.ts](../../../packages/zero/test/layer2/pipeline_test.ts) | 未直接对 `createPipeline().add(scope, mw)` 测非法 `scope` 与已撤销 `DisposeScope` 透传 `ZeroError("CONTEXT_REVOKED")` | 已完成 |
| **T-02** | **Low** | 测试盲点 (GC) | [pipeline_test.ts](../../../packages/zero/test/layer2/pipeline_test.ts) | 泄漏 `next` 的 GC 用例未覆盖 `async-next-called` 路径与本层 `mw1` 闭包追踪；缺少 `Host + definePipeline + createDerived` 反复热替换 GC 回归 | 已完成 |
| **T-03** | **Low** | 测试盲点 (类型/冻结) | [pipeline_test.ts](../../../packages/zero/test/layer2/pipeline_test.ts) | 缺少 `Pipeline<string \| undefined>` 禁止无参 `next()` 的 `@ts-expect-error`、`PipelineView` 接入 `createDerived` / 异类型 `definePipeline<I, O>` 断言，以及冻结写入抛 `TypeError` 断言 | 已完成 |
| **T-04** | **Low** | 测试盲点 | [pipeline_test.ts](../../../packages/zero/test/layer2/pipeline_test.ts) | 缺少中间件未结算前 `await Promise.resolve(); await next(x); await next(x);` 直接触发 `DUPLICATE_NEXT_CALL` 的显式用例 | 已完成 |
| **D-01** | **Low** | 文档准确性 | [step2-pipeline.md#L157](./step2-pipeline.md#L157) | 第 157 行仍写「3 处显式 `Promise.reject(...)` 出口」，实际 [pipeline.ts](../../../packages/zero/src/layer2/pipeline/pipeline.ts) 为 5 处 | 已完成 |
| **D-02** | **Low** | 文档排版 | [step2-pipeline.md#L160-L176](./step2-pipeline.md#L160-L176) | 合并空管道直通步骤后，第 176 行列表序号由 `3.` 断层跳至 `5.`（应为 `4.`） | 已完成 |

---

## 3. 问题详情与修复建议

### T-01：`createPipeline().add()` 缺少直接非法 `scope` 与已撤销 `DisposeScope` 用例

- **位置**：[pipeline_test.ts](../../../packages/zero/test/layer2/pipeline_test.ts)
- **缺口说明**：
  当前测试已覆盖 `definePipeline.add(revokedMount, mw)`，但该路径在进入 `pipeline.add()` 之前就已在 `definition.ts` 的 `ctx.use(service)` 处被 `ZeroError("CONTEXT_REVOKED")` 拦截。因此 `createPipeline().add(scope, mw)` 委托 `ScopedList.add` 时对非法 `scope`（`null` / 空白 `id` / 非函数 `onDispose`）抛 `TypeError`、以及对已撤销 `DisposeScope` 透传 `ZeroError("CONTEXT_REVOKED")` 且不污染 `size` / `version` 的行为尚无直接回归断言。
- **修复建议**：
  在 `validation` 测试分组中直接对 `pipe.add(...)` 补充：
  1. 传入 `null`、`{ id: "  ", onDispose: () => {} }`、`{ id: "x", onDispose: null }` 均抛 `TypeError` 且 `size` / `version` 不变；
  2. 传入已调用 `revoke()` 的 `ManualScope`，断言抛出 `ZeroError` 且 `err.is("CONTEXT_REVOKED") === true`，`size` 与 `version` 均未变化。

---

### T-02：GC 回归可补齐 `async-next-called`、本层中间件闭包追踪与 `Host` 反复热替换场景

- **位置**：[pipeline_test.ts](../../../packages/zero/test/layer2/pipeline_test.ts)
- **缺口说明**：
  1. 泄漏 `next` 闭包的 GC 用例已覆盖 5 种路径（同步 `next-called`、`sync-short`、`async-short`、`sync-throw`、`async-reject`），但未覆盖“先 `await`（触发 `nextCalled === false` 分支挂载结算回调）、再异步调用 `next()` 并泄漏闭包”的 `async-next-called` 路径；
  2. `leakRefs` 追踪了 `input`、`output`、`downCargo`、`termCargo`，未同时追踪 `mw1` 自身闭包（`upCargo`），未能直接证明泄漏的 `next` 也不滞留本层已卸载中间件；
  3. 对照 Step 1 `scoped_test.ts`，补充一组 `Host + definePipeline + createDerived` 连续热替换（如 500–1000 次 `mount` / `execute` / `unmount`）的 `WeakRef` 回收测试，可端到端验证组合链路零内存泄漏。
- **修复建议**：
  1. 在 `LeakMode` 中增加 `"async-next-called"`，并为所有模式增加 `upCargo` / `mw1` 追踪；
  2. 新增 `Host + definePipeline + createDerived` 反复热替换 GC 用例。

---

### T-03：编译期类型契约与冻结不可变断言补齐

- **位置**：[pipeline_test.ts](../../../packages/zero/test/layer2/pipeline_test.ts)
- **缺口说明**：
  1. 核心设计决策 #3 约定 `next(input)` 显式必传、不做可选参数省略魔法，但类型测试未用 `@ts-expect-error` 守护 `Pipeline<string | undefined>` 下无参调用 `next()` 必须编译报错；
  2. 未验证 `PipelineView<I, O>` 直接传给 `createDerived(view, ...)`（确认只读视图同样满足 `Versioned`）以及异类型 `definePipeline<ToolReq, ToolRes>("...")` 的 `PipelineDefinition<ToolReq, ToolRes>` 类型推断；
  3. 仅测了 `Object.isFrozen(pipe)` / `Object.isFrozen(def)`，未断言严格模式下写入冻结属性抛 `TypeError`（对齐 `scoped_test.ts`）。
- **修复建议**：
  补齐上述 3 组断言。

---

### T-04：`DUPLICATE_NEXT_CALL` 补充未结算前异步重调显式断言

- **位置**：[pipeline_test.ts](../../../packages/zero/test/layer2/pipeline_test.ts)
- **缺口说明**：
  当前用例测了 `await -> next() -> Promise.race` 提前结算后再重调 `next()`（覆盖 `stepSettled === true && nextCalled === true` 优先级），可再补一条中间件尚未结算前 `await Promise.resolve(); await next(x); await next(x);` 的直观用例。
- **修复建议**：
  在 `DUPLICATE_NEXT_CALL` 测试块内补充该子场景断言。

---

### D-01 & D-02：`step2-pipeline.md` 细节笔误修正

- **位置**：[step2-pipeline.md#L157](./step2-pipeline.md#L157)、[step2-pipeline.md#L160-L176](./step2-pipeline.md#L160-L176)
- **问题说明**：
  1. 第 157 行仍写「通过 3 处显式 `Promise.reject(...)` 出口」，实际 [pipeline.ts](../../../packages/zero/src/layer2/pipeline/pipeline.ts) 共 5 处：`execute` 非法 `terminal`、`invokeTerminal` catch、`next` duplicate、`next` stale、`dispatch` catch；
  2. 第 176 行列表序号从 `3.` 直接跳至 `5.`，应修正为 `4.`。
- **修复建议**：
  将两处文案同步修正为 `5 处显式 Promise.reject(...) 出口` 与序号 `4.`。

---

## 4. 已知设计权衡与架构备查（非缺陷）

1. **同步短路返回的微任务结算边界**：在 [pipeline.ts#L115-L127](../../../packages/zero/src/layer2/pipeline/pipeline.ts#L115-L127) 中，`nextCalled === false` 统一走 `Promise.prototype.then.call(Promise.resolve(rawResult), ...)`，以避免对普通对象提前探测 `.then` 导致自定义 thenable 的 `.then` getter 被读取两次，并保持同步/异步返回语义对称。因此同步短路返回的 `stepSettled` 置位发生在结算微任务内（严格早于外层 `await next()`、调用方 `await execute()` 恢复及后续所有宏任务），但晚于同步短路后立刻在当前同步栈或预先 `queueMicrotask` 中触发的泄漏 `next()`。该权衡已在 [step2-pipeline.md#L173](./step2-pipeline.md#L173) 显式记录。
2. **`definition.ts` 本地保留 `provideService` / `readFromMount`**：与 `scoped/registry.ts` 存在 ~35 行对称辅助函数，这是遵循 Sheriff 门面封装边界（不向公共 `@escyezi/zero` 导出内部辅助、不深导同层私有文件）的有意取舍；若后续 Step 3+ 还有更多声明式服务蓝图，可再统一评估是否抽离内部共享约束。

---

## 5. 收口与验收清单

- [x] **T-01**：在 `pipeline_test.ts` 补齐 `createPipeline().add()` 直接非法 `scope` 与已撤销 `DisposeScope` 用例；
- [x] **T-02**：在 `pipeline_test.ts` 补齐 `async-next-called`、`mw1` 闭包追踪及 `Host + definePipeline + createDerived` 反复热替换 GC 用例；
- [x] **T-03**：在 `pipeline_test.ts` 补齐无参 `next()` `@ts-expect-error`、`PipelineView` 接入 `createDerived`、异类型 `definePipeline` 签名与冻结写入抛 `TypeError` 断言；
- [x] **T-04**：在 `pipeline_test.ts` 补齐 `await -> await next() -> await next()` 未结算前重调用例；
- [x] **D-01 / D-02**：修正 `step2-pipeline.md` 第 157 行与第 176 行两处笔误；
- [x] **终审验收**：重跑 `bun run fmt && bun run lint`、`bun run test`（159/159）、Layer 2 全 13 文件 100.00% Funcs / 100.00% Lines 覆盖率与严格 `tsc` 探针全绿，并同步本记录状态。
