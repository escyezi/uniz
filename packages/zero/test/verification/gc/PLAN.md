# Layer 0 & Layer 1 GC 内存回收、规模边界与跨运行时验证计划

## 1. 目标与定位

除功能与时序正确性外，作为长期常驻进程的插件微内核，Layer 0 & Layer 1 还必须验证四类非功能可靠性：
1. **无内存与引用泄漏（GC 验证）**：卸载动态插件、失败回滚与停机后，宿主内部不会残留对 Service 实例、插件对象或 `onDispose` 闭包的强引用；
2. **大规模与深链依赖边界**：在大量插件、宽扇出和深线性链场景下保持可预期耗时，并明确递归规划器的栈深上限；
3. **跨运行时零依赖兼容**：确保 `@escyezi/zero` 不隐式依赖 Bun 专有 API，可在 Node 22+ 等标准 JS 运行时直接运行；
4. **真实业务语义验证**：衔接 `apps/uni` 真实模块原型，验证设计边界而非仅测抽象原语。

### 覆盖源码与参考基线
- [host.ts](../../../src/layer1/host.ts)（`clearAllState`、`detach`、内部 `Map` / `Array` 清理）
- [planner.ts](../../../src/layer1/planner.ts#L104-L130)（当前递归 DFS `visit`）
- [EVALUATION.md](../../../../zero-demo/EVALUATION.md)（真实插件实战评测方法参考）

---

## 2. 详细验证方案（4 大模块）

### 2.1 GC 强引用释放与热插拔防泄漏验证
利用标准 `WeakRef`（辅以 Bun 的 `Bun.gc(true)` 触发同步 Full GC，多轮让出事件循环确保回收稳定）：

1. **`shutdown()` 彻底释放内部强引用**：
   - 在独立作用域函数内构造携带大 `Uint8Array`（如 1MB）的静态 Service、静态 `onDispose` 闭包、动态插件定义及动态 `onDispose` 闭包，并记录各自的 `WeakRef`；
   - 执行 `await host.boot(...)` → `host.mount(...)` → `await host.shutdown()`，保持 `host` 变量本身仍存活（验证是 `clearAllState()` 释放了引用，而非整个 `host` 被回收）；
   - 触发 `Bun.gc(true)` 后断言：静态 Service、静态 `onDispose` 闭包、动态插件定义、动态 `onDispose` 闭包的 `weakRef.deref()` 均为 `undefined`。
2. **`boot()` 失败回滚后彻底释放**：
   - 单元 A 创建带大对象的 Service 并挂 `onDispose`，单元 B 抛错触发回滚；
   - `host` 保持存活，强制 GC 后验证单元 A 的 Service 实例与 `onDispose` 闭包均被回收。
3. **长寿命宿主高频热插拔无泄漏（10,000 轮）**：
   - 在同一个 `running` 状态的 `Host` 上连续执行 10,000 次 `mount(plugin_i)` → `unmount(plugin_i)`（混合 20% 中途抛错回滚的 `mount`）；
   - 对每 500 轮抽样保存动态插件对象及其内部大载荷闭包的 `WeakRef`；
   - 强制 GC 后断言所有已卸载/回滚的抽样 `WeakRef` 均已回收，且前后 `heapUsed` 增量维持在低水位（不随轮次线性增长）。
4. **已卸载插件与撤销上下文隔离检查**：
   - 确认被外部意外保留的已撤销 `MountContext` 不会反向滞留其他后续已卸载插件的 `hooks` 数组或 `MountedDynamicPlugin` 记录。

### 2.2 规模与依赖图深度压力测试
1. **宽规模装配与停机基线**：
   - 构造 `500` 个静态单元（随机宽 DAG，含 `provide` + `run`）+ `500` 个动态插件，执行 `boot` → `mountAll` → 逆序 `shutdown`，记录耗时并断言总耗时处于合理阈值（如 `< 500ms`），且所有 `onDispose` 计数精确为 `1000`。
2. **深线性链栈深边界探测**：
   - 构造线性链 `S_0 <- S_1 <- ... <- S_n`，分别测试 $n \in \{200, 1000, 3000, 8000\}$；
   - **已知架构风险**：[planner.ts](../../../src/layer1/planner.ts#L104-L130) 的 `visit()` 当前为递归 DFS，超深链可能触发 `RangeError: Maximum call stack size exceeded`；
   - **验收策略**：先以实测数据确认当前 Bun 下的栈深上限；若决定彻底消除深链栈溢出风险，可将 `visit()` 改写为显式迭代栈 DFS，并将 `n = 10_000` 纳入长期回归基准。

### 2.3 跨运行时兼容性验证（Node 22+ / Deno）
- **背景**：Layer 0 & Layer 1 定位零外部依赖纯标准 TS/JS，且 `host.ts` 使用了 ES2024 `Promise.withResolvers()`。
- **方案**：在 `packages/zero/test/verification/gc/`（或独立脚本）维护一份无 `bun:test` 依赖的轻量冒烟脚本 `cross_runtime_smoke.mjs`（或 `.ts`，使用标准 `node:assert/strict`）：
  - 直接导入 `packages/zero/src/index.ts`；
  - 跑通静态拓扑装配、私有 Service 隔离、`mount`/`mountAll`/`unmount` 回滚、并发 `shutdown()` 与 `DISPOSE_FAILED`/`ROLLBACK_FAILED` 错误聚合；
  - 若本机或 CI 安装了 Node 22+（支持 `--experimental-strip-types` 或原生 TS），直接执行 `node packages/zero/test/verification/gc/cross_runtime_smoke.ts` 验证通过；若未安装则给出清晰的跳过/环境提示。

### 2.4 真实业务模块原型验证（语义可靠性）
- **定位**：参考 [EVALUATION.md](../../../../zero-demo/EVALUATION.md) 的实践经验（在写 `zero-demo` 时发现了 `LifecycleService` 异步开闸与动态同步热卸载的语义边界），定期用真实业务复杂度校验契约设计。
- **候选验证场景**（不污染 `packages/zero` 自身代码，作为独立实验或临时分支验证）：
  - 从 `apps/uni` 选取 1~2 个具备真实异步启停、重连定时器、外部连接排空及多扩展点注册的子模块（如消息平台连接 + 命令/工具插件注册），基于 `@escyezi/zero` 做最小装配原型；
  - 重点评估：类型推导是否零 `as` 断言、异步停机排空是否自然、测试替换依赖是否比当前 DI 容器更轻、是否存在新的契约摩擦点；
  - 发现的任何语义或实现缺陷反哺为 `packages/zero/test/` 中的正式回归测试。

---

## 3. 测试文件规划与退出标准

- **建议测试文件**：
  - `packages/zero/test/verification/gc/gc_leak_test.ts`（第 2.1 节，纳入默认 `bun test` 或按需运行）
  - `packages/zero/test/verification/gc/scale_depth_test.ts`（第 2.2 节）
  - `packages/zero/test/verification/gc/cross_runtime_smoke.ts`（第 2.3 节，供 Node 22+ / Bun 双运行时手动或 CI 执行；不以 `*_test.ts` 命名，避免影响 `bun test` 自动发现）
- **运行命令**：
  - GC 与规模测试：`bun test packages/zero/test/verification/gc`
  - Node 跨运行时验证：`node packages/zero/test/verification/gc/cross_runtime_smoke.ts`
- **退出标准**：
  - `shutdown()`、`boot()` 回滚与 10,000 次热插拔循环后所有抽样 `WeakRef` 均成功回收；
  - 宽图与深链压测结果符合既定阈值（若改为迭代 DFS，10,000 节点深链稳定通过）；
  - Node 22+ 跨运行时冒烟零兼容性报错。
