# Layer 1 黑盒状态机测试报告

## 1. 结论摘要

- **结论**：经过多轮随机状态机建模、对抗探针扩展与 **65,000 轮（800,527 步 / 872,941 次全量不变量检查）** 持续压测，在修复了发现的 **3 处小范围真实漏洞** 后，Layer 0 & Layer 1 状态机全部不变量 **0 失败、0 未处理 Promise 拒绝**，**未发现需要大规模重构的结构性问题**。
- **生产源码行覆盖率**（`bun --cwd packages/zero test --coverage`）：
  - `src/index.ts`、`src/layer0/plugin.ts`、`src/layer0/service.ts`、`src/layer1/errors.ts`、`src/layer1/planner.ts`、`src/layer1/scope.ts`、`src/layer1/validate.ts`：全部 **100.00%**（函数 & 行）
  - `src/layer1/host.ts`：**100.00% 函数 / 99.32% 行**（仅 `shutdown()` 最外层防御性兜底 `catch` 2 行未触发）

---

## 2. 测试实现与验证架构

本次测试严格遵守黑盒边界，**仅从公开入口 [src/index.ts](../../../src/index.ts) 导入符号**，不依赖任何 Layer 1 私有模块：

| 文件 | 职责 |
| --- | --- |
| [oracle.ts](./oracle.ts) | 零依赖 SplitMix32 PRNG、手动 `Deferred` 门控、外部 `ScopedMap` 原子性载体、独立参考模型 `HostOracle`（含 `fatalErrors` 旁路通道）、独立 Kahn 入度算法图校验器（与 `planner.ts` 的 3 色 DFS 做差分校验）、8 条全局不变量断言与 9 方法阶段/重入矩阵探针 |
| [runner.ts](./runner.ts) | 4 种随机动作画像（`balanced` / `boot_heavy` / `dynamic_heavy` / `adversarial_heavy`）、确定性并发异步交错场景（`runConcurrentAsyncEpisode`）及 8 类边界对抗场景（`runEdgeTimingEpisode`） |
| [state_machine_test.ts](./state_machine_test.ts) | `bun:test` 入口，内置 `unhandledRejection` 哨兵及遥测自检（断言 5 阶段、全部动作类别、全部 13 个 `ZeroErrorCode` 与 3 类撤销上下文均真实命中） |

### 8 条每步必检全局不变量
1. `PHASE_MONOTONIC`：阶段严格单调递增（`created → booting → running → shutting_down → stopped`），永不回退或复生。
2. `MOUNTED_EXACT_SNAPSHOT`：`mountedPlugins()` 与参考模型逐项引用一致、始终冻结且每次返回新快照数组。
3. `BINDINGS_EXACT_AND_GATED`：仅 `running` 阶段可读且绑定值（含 `null`/`false`/`0`/`-0`/`""`/`NaN`/`0n`）以 `Object.is` 精确守恒；非 `running` 阶段必抛 `INVALID_PHASE`。
4. `MOUNT_ATOMICITY`：`mount` / `mountAll` 任意失败后，`mountedPlugins()` 与外部 `ScopedMap` 状态与调用前完全一致。
5. `DISPOSE_EXACT_ONCE_AND_ORDER`：每次清理与回滚精确执行预期次数（含重复函数引用不去重），顺序严格满足「动态逆挂载 → 静态逆拓扑 → 单元内 LIFO」，并独立校验每个静态单元释放时下游均已释放、上游均未释放。
6. `ASYNC_API_NEVER_SYNC_THROW`：`boot()` 与 `shutdown()` 在任意状态下绝不同步 throw，必返回 Promise 且必定 settle。
7. `ERROR_AGGREGATION_CONTRACT`：纯清理（`unmount`/`shutdown`）逐项校验 `DISPOSE_FAILED` 的 `cause` 与冻结 `errors`；回滚无清理错时原样 `Object.is` 透传主错误，有清理错时逐项校验 `ROLLBACK_FAILED`。
8. `ID_SPACE_CONSISTENCY`：静态插件 `id` 与活跃动态插件 `id` 全局互斥；动态卸载/回滚后立即可复用，静态 `id` 在 `running` 期持续占用，未冻结手造对象被外部篡改后仍按挂载快照隔离。

---

## 3. 发现的问题与修复记录

### 3.1 Layer 1 源码真实漏洞（3 处，均已小改动修复并纳入常驻回归）

| 编号 | 严重度 | 位置 | 根因与影响 | 修复方案 |
| --- | --- | --- | --- | --- |
| **Bug #1** | **高** | [host.ts](../../../src/layer1/host.ts)（`mount` / `mountAll` / `unmount` / `use` / `tryUse`） | `syncBusy` 重入锁原本只在 `mountBatch` 预检循环之后才置 `true`（且 `unmount` 预检与 `use`/`tryUse` 未加锁）。当 `mountAll([p1, hostileP2])` 的 `hostileP2.id` 或数组元素 getter 触发重入时，可直接调用 `host.mount(p1)`（导致重复挂载并覆盖首份 hooks 泄漏清理）或调用 `host.shutdown()`（导致在 `shutting_down` 阶段继续执行 `mount()`）；`host.use(hostileSvc)` 的 `id` getter 也可在中途触发 `shutdown()`。 | 新增 `runSyncOperation` 与 `runSyncRead`，在读取用户传入数组、插件描述符及服务令牌之前即获取 `syncBusy` 锁（同时消除了 `mountBatch` 与 `unmount` 的重复加锁代码）。 |
| **Bug #2** | **中** | [validate.ts](../../../src/layer1/validate.ts)（`assertNotThenable`） | 原实现对 `value instanceof Promise` 直接调用 `value.catch(() => {})`。若同步回调（`register`/`mount`/动态 `onDispose`）返回的 rejected `Promise` 自身重写了抛错的 `.catch` 或 `.then`（或子类重写抛错的 `[Symbol.species]`），会抛出恶意错误绕过 `ZeroError("ASYNC_NOT_SUPPORTED")`，并可能泄漏未处理拒绝。 | 对 `value instanceof Promise` 改用 `try { Promise.prototype.then.call(value, undefined, () => {}); } catch {}` 绕过实例方法篡改与异常 `Symbol.species`，稳定抛出 `ASYNC_NOT_SUPPORTED` 且不泄漏拒绝。 |
| **Bug #3** | **中** | [host.ts](../../../src/layer1/host.ts)（`boot` 单元执行）与 [validate.ts](../../../src/layer1/validate.ts) | 原实现 `isThenable(rawResult) ? await rawResult : rawResult` 对自定义 thenable 读取了两次 `.then` 属性。面对一次性 `.then` getter（第 1 次返回函数、第 2 次返回 `undefined`），`.then` 回调不会被调用，返回值退化为原始对象，且因误走 `await` 延迟了 `scope.revoke()`。 | 将 `isThenable` 替换为单次读取的 `getThenMethod(value)`；`boot()` 对原生 `Promise` 直接 `await`，对自定义 thenable 使用单次读取到的 `thenFn` 包装 `new Promise(...)` 后 `await`。 |

> 说明：基线提交 `634beee` 已前置修复了不可打印抛错导致 `shutdown()` 挂起以及已挂载可变插件 `unmount` 重校验问题，本次压测一并对这两项做了高强度回归验证（`throw_unprintable` 命中 26,274 次，`mutable_dynamic_descriptor` 命中 12,075 次）。

### 3.2 测试模型自身迭代加固记录
在构建与审计 Oracle 过程中同步修正了 3 处测试框架自身盲点，避免假阳性或漏检：
1. **PRNG 相关性**：初版裸 xorshift32 在顺序 seed 下首拍强相关导致并发场景某分支零命中 → 改为 SplitMix32 雪崩混合。
2. **同步回滚采样时机**：同步 `boot` 失败时首条静态 `onDispose` 在 `host.boot()` 返回前即同步执行 → 将 `timelineBefore` 采样提前到调用 `host.boot()` 之前。
3. **回调内失败防吞咽**：`onDispose` 回调内触发的 `oracle.fail()` 若仅靠 throw 会被宿主 best-effort 清理捕获进 `DISPOSE_FAILED` → 新增 `oracle.fatalErrors` 旁路通道，并在 `unmount`/`shutdown` 启用逐项精确错误列表及 `shutdown` Phase 1 挂载列表逐步收缩校验。

---

## 4. 大规模压测遥测统计（终版代码）

执行规模：**50,000 轮随机多画像状态机 + 10,000 轮并发异步交错 + 5,000 轮边界对抗 = 65,000 轮**，总耗时 **6,299 ms**，失败数 **0**，`unhandledRejection` **0**。

### 4.1 总体与阶段覆盖
| 指标 | 计数 |
| --- | ---: |
| 总测试轮次（`runs`） | 65,000 |
| 随机状态机步数（`steps`） | 800,527 |
| 全量不变量校验（`invariantChecks`） | 872,941 |
| `phase = created` 观测 | 55,983 |
| `phase = booting` 观测 | 103,258 |
| `phase = running` 观测 | 453,271 |
| `phase = shutting_down` 观测 | 107,641 |
| `phase = stopped` 观测 | 468,641 |

### 4.2 动作空间命中分布
| 动作类别 | 命中次数 |
| --- | ---: |
| `boot_valid` | 129,733 |
| `boot_preflight_fail` | 8,394 |
| `boot_exec_fail` | 6,802 |
| `mount_single` | 154,503 |
| `mount_all` | 118,014 |
| `unmount` | 117,794 |
| `read_service` | 75,815 |
| `probe_revoked_ctx` | 67,288 |
| `shutdown` | 123,704 |

### 4.3 全部 13 个 `ZeroErrorCode` 验证命中
| 错误码 | 命中次数 |
| --- | ---: |
| `INVALID_PHASE` | 2,820,583 |
| `REENTRANT_OPERATION` | 421,691 |
| `CONTEXT_REVOKED` | 167,795 |
| `INVALID_ARGUMENT` | 82,845 |
| `ASYNC_NOT_SUPPORTED` | 33,492 |
| `SERVICE_NOT_FOUND` | 31,467 |
| `DUPLICATE_PLUGIN` | 30,512 |
| `DISPOSE_FAILED` | 27,881 |
| `DUPLICATE_SERVICE` | 27,318 |
| `ROLLBACK_FAILED` | 18,018 |
| `INVALID_SERVICE_VALUE` | 1,605 |
| `DEPENDENCY_CYCLE` | 846 |
| `MISSING_DEPENDENCY` | 821 |

### 4.4 回调内重入、并发窗口与撤销上下文探针
| 探针场景 | 命中次数 |
| --- | ---: |
| `mount` 回调内全矩阵探针 | 69,157 |
| `shutdown_phase2` 静态清理内探针 | 58,431 |
| `boot_unit` 静态执行内探针 | 44,990 |
| `concurrent_shutdown` 外部并发探针 | 37,692 |
| `boot_register` 注册回调内探针 | 25,694 |
| `mountAll_rollback` 批量回滚内探针 | 21,562 |
| `concurrent_boot` 异步启动挂起外部探针 | 20,000 |
| `shutdown_phase1` 动态清理内探针 | 11,518 |
| `mount_rollback` 单插件回滚内探针 | 10,867 |
| `boot_rollback` 静态回滚内探针 | 8,021 |
| `concurrent_boot_rollback` 异步回滚挂起外部探针 | 4,553 |
| `unmount_dispose` 卸载钩子内探针 | 3,368 |
| 已撤销 `BootContext` 探针 | 26,657 |
| 已撤销 `BootRegisterContext` 探针 | 17,808 |
| 已撤销 `MountContext` 探针 | 12,974 |

### 4.5 25 项对抗特性命中
`falsy_service_value` (82,129)、`post_reg_deps_mutation` (61,698)、`duplicate_hook_ref` (58,783)、`sync_microtask_revoke` (43,398)、`duplicate_static_hook_ref` (40,706)、`caught_dup_provide_recovery` (26,469)、`null_proto_deps` (26,408)、`throw_unprintable` (26,274)、`throw_null_or_primitive` (25,996)、`duplicate_edge_alias` (25,175)、`static_custom_thenable` (20,198)、`mutable_dynamic_descriptor` (12,075)、`revoked_mount_ctx_in_dispose` (11,598)、`proto_dep_key` (10,901)、`custom_object_thenable` (9,626)、`callable_thenable` (9,539)、`native_rejected_promise` (9,439)、`mount_use_invalid_rollback` (9,107)、`throwing_then_getter` (8,984)、`mount_use_missing_rollback` (8,907)、`throw_undefined` (8,744)、`revoked_boot_ctx_in_dispose` (4,999)、`preflight_getter_reentrancy` (625)、`hostile_promise_catch` (625)、`oneshot_then_getter` (625)。

---

## 5. 结构性评估与后续建议

- **无结构性缺陷**：Layer 1 的一次性单调状态机、冻结绑定表、`syncBusy` 非重入锁、两段逆序 `shutdown` 以及 `ZeroError` 聚合体系在 65,000 轮随机与对抗压测中表现高度自洽，未暴露需要重写架构的缺陷。
- **留待其他专项验证目录跟进的已知边界**：
  1. `planner.ts` 递归 DFS 的深线性链栈深阈值 → 按 [../gc/PLAN.md](../gc/PLAN.md) 压测评估是否改写为迭代 DFS；
  2. 大规模随机 DAG/环路径语法解析与变异测试杀伤率 → 分别按 [../graph/PLAN.md](../graph/PLAN.md) 与 [../PLAN.md](../PLAN.md) 继续落地。

---

## 6. 复现与运行命令

```bash
# 默认快速套件（500 状态机 + 120 并发 + 100 边界，耗时 ~100ms）
bun test packages/zero/test/verification/state_machine

# 中高强度压测（6,500 轮，耗时 ~0.7s）
ZERO_SM_RUNS=5000 ZERO_SM_CONCURRENT_RUNS=1000 ZERO_SM_EDGE_RUNS=500 \
  bun test packages/zero/test/verification/state_machine

# 单 seed 精准复现
ZERO_SM_SEED=<seed> ZERO_SM_PROFILE=balanced \
  bun test packages/zero/test/verification/state_machine
```
