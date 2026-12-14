# Layer 1 黑盒状态机模型测试计划（Stateful Property Testing）

## 1. 目标与定位

现有 [host_boot_test.ts](../../layer1/host_boot_test.ts)、[host_dynamic_test.ts](../../layer1/host_dynamic_test.ts)、[host_shutdown_test.ts](../../layer1/host_shutdown_test.ts) 属于按场景手写的示例测试，尽管行覆盖率已达 99%+，仍难以穷尽“多步交错操作 + 随机失败回滚 + 回调内重入 + 历史上下文越权”的组合状态空间。

本目录通过**黑盒参考模型（Reference Oracle）+ 确定性随机动作序列**，在公开 `Host` API 边界上持续检验全部生命周期不变量，定位隐蔽的状态残留、顺序漂移与竞态边界。

### 覆盖源码与契约基线
- [host.ts](../../../src/layer1/host.ts)
- [scope.ts](../../../src/layer1/scope.ts)
- [validate.ts](../../../src/layer1/validate.ts)
- [errors.ts](../../../src/layer1/errors.ts)
- 行为规范：[layer1/README.md](../../../src/layer1/README.md)

---

## 2. 模型与测试架构设计

### 2.1 确定性随机与可复现机制
- **零外部依赖 PRNG**：内置 xorshift32（参考 `packages/kernel3/machine_test.ts`），不引入第三方 fuzz 库。
- **可复现环境变量**：
  - `ZERO_SM_SEED`：指定单个 seed 直接复现失败序列；
  - `ZERO_SM_RUNS`：控制总轮次（默认 `500` 轮，每轮 `25~50` 步，总耗时控制在 `< 1.5s`；压测可设 `5000`）。
- **失败诊断**：每步记录可序列化动作摘要，失败时打印 `seed`、步序号、完整动作轨迹及被违反的不变量名称，便于零成本复现。

### 2.2 独立参考模型（Reference Oracle）
Oracle 不复用 Layer 1 内部实现，仅依据规范维护最简影子状态：

| 模型字段 | 含义 |
| --- | --- |
| `phase` | 预期当前阶段（`created` / `booting` / `running` / `shutting_down` / `stopped`） |
| `staticPluginIds` | 成功 `boot` 后保留的静态插件 `id` 集合 |
| `bindings` | 冻结后的 `Map<ServiceDefinition, { value, serviceId, pluginId }>` |
| `mounted` | 按挂载顺序排列的活跃动态插件列表及其已注册同步 `onDispose` 标记栈 |
| `staticDisposeStack` | 按执行完成顺序列出的静态 `onDispose` 标记栈（逆拓扑 + 单元内 LIFO 的自然映射） |
| `revokedContexts` | 历史收集的全部 `BootRegisterContext` / `BootContext` / `MountContext` 引用 |
| `externalRegistry` | 挂在静态 Service 上的测试用 `ScopedMap`，用于验证动态挂载/失败回滚/卸载的外部强原子性 |
| `disposeCounts` | `Map<HookId, number>`，追踪每个已注册 `onDispose` 的实际调用次数与全局执行时间线 |

---

## 3. 随机动作空间（Action Space）

每轮初始化一个新的 `Host` 与一组 Service 令牌池（含公开令牌、私有令牌、与现有令牌同 `id` 不同引用的伪造令牌），按权重随机生成并执行以下动作：

1. **`BOOT_SUCCESS`**：空数组、空静态插件、多插件随机合法 DAG（含 `provide` / `run`、`deps` / `optDeps`、同步/异步工厂混合、每单元注册 0~3 个同步/异步 `onDispose`）。
2. **`BOOT_PREFLIGHT_FAIL`**：非法数组、混入动态插件、空白 `id`、重复静态插件引用/id、重复 Service 引用/id、缺失必填依赖、环依赖、`register` 返回 thenable。
3. **`BOOT_EXEC_FAIL`**：在随机第 $k$ 个拓扑单元触发同步抛错、异步 reject 或返回 `undefined`；并随机使部分已注册的静态回滚钩子抛错。
4. **`MOUNT_SINGLE`**：
   - 合法新动态插件（读写 `ctx.use` / `ctx.tryUse`，向 `ScopedMap` 注册 1~2 个 key，挂 0~3 个含重复函数引用的 `onDispose`）；
   - 重复对象引用、同 `id` 动态冲突、同 `id` 静态冲突；
   - `mount` 中途抛错（含 `ScopedMap` key 冲突）、返回 thenable；
   - 随机让失败回滚钩子抛错或返回 thenable。
5. **`MOUNT_ALL`**：空批次、合法多插件批次、批次内重复 ref/id、与活跃插件冲突、第 $k$ 个插件失败触发整批逆序回滚（含单/多钩子回滚抛错）。
6. **`UNMOUNT`**：已挂载引用、未挂载新引用、同 `id` 不同对象引用；含清理钩子正常、抛错、返回 thenable 混合。
7. **`READ_SERVICE`**：调用 `host.use` / `host.tryUse`（已提供、未提供、同名异引用、私有 Service 伪造令牌）。
8. **`SHUTDOWN`**：在任意阶段调用，并在 `running` → `shutting_down` 时随机并发发起 2~3 次 `host.shutdown()`。
9. **`PROBE_REVOKED_CTX`**：随机挑选历史已失效的 `BootRegisterContext` / `BootContext` / `MountContext`，调用其全部方法，验证必抛 `CONTEXT_REVOKED`。
10. **`IN_CALLBACK_REENTRY`**：在 `register`、`create`、`execute`、`mount`、`mount` 回滚 `onDispose`、`mountAll` 回滚 `onDispose`、`unmount` `onDispose`、`shutdown` Phase 1/2 `onDispose` 回调内，随机触发 `boot` / `mount` / `mountAll` / `unmount` / `use` / `tryUse` / `shutdown`，按阶段矩阵校验精确错误码或 Promise 复用语义。

---

## 4. 每步必检全局不变量（8 条）

每次动作结束后立即运行 `assertInvariants(host, oracle)`：

1. **`PHASE_MONOTONIC`**：阶段序号单调递增（`created(0) <= booting(1) <= running(2) <= shutting_down(3) <= stopped(4)`），进入 `stopped` 后永不复生。
2. **`MOUNTED_EXACT_SNAPSHOT`**：`host.mountedPlugins()` 与 `oracle.mounted` 引用及顺序完全一致；返回值 `Object.isFrozen(...) === true` 且连续调用返回不同数组引用。
3. **`BINDINGS_EXACT_AND_GATED`**：仅 `running` 阶段可读且绑定值恒定不变；其他阶段调用 `use` / `tryUse` 必抛 `INVALID_PHASE`。
4. **`MOUNT_ATOMICITY`**：任何 `mount` / `mountAll` 失败后，`host.mountedPlugins()` 与 `externalRegistry` 内容与调用前完全一致，无半挂载残留。
5. **`DISPOSE_EXACT_ONCE_AND_ORDER`**：
   - 任何尚未释放的活跃钩子调用次数为 `0`；
   - 每次 `unmount` / 失败回滚 / `shutdown` 后，应释放的钩子调用次数精确为 `1`（若同一函数引用被注册 $m$ 次则精确执行 $m$ 次），且时间线严格满足「动态逆挂载序 → 静态逆拓扑序 → 单元内 LIFO」。
6. **`ASYNC_API_NEVER_SYNC_THROW`**：`boot()` 与 `shutdown()` 在任何阶段绝不同步抛错，必须返回 Promise 且必定 settle。
7. **`ERROR_AGGREGATION_CONTRACT`**：
   - 纯清理操作（`unmount` / `shutdown`）有错误时必抛 `ZeroError("DISPOSE_FAILED")`，`cause === errors[0]` 且 `Object.isFrozen(errors) === true`；
   - 失败回滚无清理错误时原样透传主错误（`Object.is(err, primary)`）；有清理错误时必抛 `ZeroError("ROLLBACK_FAILED")`，`cause === primary` 且 `errors` 按发生顺序冻结保存全部清理错误。
8. **`ID_SPACE_CONSISTENCY`**：`running` 阶段静态插件 `id` 与活跃动态插件 `id` 互斥；动态插件 `unmount` 或回滚后其 `id` 立即可被新对象复用，静态插件 `id` 始终被占用直到 `stopped`。

---

## 5. 测试文件规划与退出标准

- **建议测试文件**：
  - `packages/zero/test/verification/state_machine/state_machine_test.ts`
- **运行命令**：
  - 常规：`bun test packages/zero/test/verification/state_machine`
  - 重压：`ZERO_SM_RUNS=5000 bun test packages/zero/test/verification/state_machine`
  - 复现：`ZERO_SM_SEED=<seed> bun test packages/zero/test/verification/state_machine`
- **退出标准**：
  - 默认 500 轮随机序列 + 重压 5,000 轮零失败、零 unhandled rejection；
  - 8 条全局不变量与 10 类随机动作在覆盖统计中均被充分命中（每类动作命中次数 > 0）。
