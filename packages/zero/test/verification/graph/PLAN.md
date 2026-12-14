# Layer 1 静态依赖图随机属性测试计划（Graph Property-Based Testing）

## 1. 目标与定位

[planner.ts](../../../src/layer1/planner.ts) 负责在零副作用前提下完成必填依赖校验、有效依赖边（`deps` + 已注册 `optDeps`）构建、环检测与确定性拓扑排序；其输出又直接决定 `host.boot()` 的串行装配序与回滚/停机的逆拓扑释放序。

现有 [planner_test.ts](../../layer1/planner_test.ts) 仅验证了少量手工构造的小图（3~5 个节点）。本目录通过**随机 DAG 与随机有环图属性测试**，在数百张高多样性图结构上检验排序正确性、确定性、私有 Service 隔离性、环路径准确性与端到端逆拓扑释放不变量。

### 覆盖源码与契约基线
- [planner.ts](../../../src/layer1/planner.ts)
- [host.ts](../../../src/layer1/host.ts)（`boot` 与 `shutdown` 拓扑执行段）
- 规范说明：[layer1/README.md](../../../src/layer1/README.md) 第 5 节

---

## 2. 随机图生成器设计

- **确定性 PRNG**：零外部依赖 xorshift32，支持 `ZERO_GRAPH_SEED` 复现和 `ZERO_GRAPH_SAMPLES` 控制采样数（默认每类属性 `300` 张图）。
- **图拓扑维度覆盖**：
  - 节点规模：$N \in \{0, 1, 2, 3, 5, 10, 25, 60, 120\}$；
  - 节点类型比例：`ProvideUnit` 与 `RunUnit` 随机混合（含全 `provide`、全 `run`、单插件多单元、多插件跨依赖）；
  - 边类型与密度：稀疏（$p=0.05$）、中等（$p=0.2$）、稠密（$p=0.5$）、全连 DAG、星形、菱形、多层宽扇出；
  - 边组合：`deps` 必填边、已注册 `optDeps` 边、未注册 `optDeps`、**同名异引用伪造 `optDeps`**、同一上游在同节点 `deps`/`optDeps` 多个 key 中重复出现。

---

## 3. 核心属性测试清单（6 组）

### 3.1 DAG 拓扑合法性与排列守恒
- 对 300 张随机 DAG 运行 `planStaticBoot(units)`：
  1. 输出数组长度精确等于输入 `units.length`，且为输入的严格排列（无丢失、无重复、引用完全一致）；
  2. 对每个单元 `u` 的全部 `deps` 及所有已注册 `optDeps`，若上游提供者为 `p`，必满足 `order.indexOf(p) < order.indexOf(u)`。

### 3.2 确定性与无依赖顺序稳定性
- **确定性**：对同一批 `units` 连续运行多次 `planStaticBoot`，输出数组逐项引用相等。
- **无依赖保持注册序**：生成 100 组无有效依赖边的随机单元列表（含多插件、单插件多 `provide`/`run`、以及任意数量的未注册 `optDeps`），断言输出与输入注册顺序完全一致。
- **独立连通分量顺序**：生成多个互无边连接的子图随机拼接，验证同一无依赖子图间不被莫名重排。

### 3.3 私有 Service 引用级隔离不变量
- 对 200 张随机 DAG：
  1. 先记录原始规划结果 `baseline = planStaticBoot(units)`；
  2. 为图中每个 `ProvideUnit` 伪造一个同 `service.id` 但不同对象引用的 `ServiceDefinition`；
  3. 随机将这些伪造令牌塞入图中任意节点（包括该 `ProvideUnit` 自身及其上游节点——若按 `id` 错配会制造假环或改变顺序）的 `optDeps` 中；
  4. 断言新规划结果与 `baseline` 逐项完全一致，绝不抛 `DEPENDENCY_CYCLE`；
  5. 抽样送入 `host.boot()` 验证运行时对应 `ctx.optDeps[k]` 恒为 `undefined`。

### 3.4 端到端随机 DAG：串行装配与逆拓扑释放不变量
- 抽取 100 张随机 DAG 转换为真实静态插件集合，对每张图分别验证两种场景：
  1. **完整装配 + 正常停机**：
     - 维护 `alive: Map<ServiceDef, boolean>` 与 `disposedUnits: Set<BootUnit>`；
     - 每个单元执行 `create`/`execute` 时断言：所有 `deps` 与已注册 `optDeps` 对应的上游均 `alive === true`，且当前无其他单元并发执行（严格串行）；
     - `shutdown()` 中每个单元执行 `onDispose` 时断言：它所依赖的全部上游仍 `alive === true`，且所有依赖它的下游单元均已进入 `disposedUnits`；
     - 单元内注册多个 `onDispose` 时验证 LIFO 顺序。
  2. **随机故障点 $k$ 失败回滚**：
     - 让拓扑序中第 $k$ 个单元在注册若干部分 `onDispose` 后失败（同步抛错 / 异步 reject / 返回 `undefined`）；
     - 断言第 $k+1 \dots N-1$ 个单元从未执行；
     - 断言第 $k$ 个（部分钩子）至第 $0$ 个单元按严格逆拓扑 + 单元内 LIFO 释放，每个单元释放时其已启动的下游均已先释放、上游仍存活。

### 3.5 随机有环图检测与最小闭环路径校验
- 生成 200 张随机含环图，覆盖 5 种成环形态：
  1. 单节点自环（经 `deps` 或经 `optDeps`）；
  2. 2~12 节点多步环（纯 `deps` / 纯 `optDeps` / 混合）；
  3. **带非环前缀的环**（如 `boot.run -> entry -> c0 -> c1 -> ... -> c0`，验证前缀不会混入环路径）；
  4. 多连通分量中仅局部存在环；
  5. 同一图内存在多条环。
- 对每张图断言：
  - `planStaticBoot` 必抛 `ZeroError("DEPENDENCY_CYCLE")`；
  - 解析错误消息中的路径 `n0 -> n1 -> ... -> nm`：必满足 `n0 === nm`、$m \ge 1$、中间节点不重复（最小简单环），且每一跳 `(ni -> n_{i+1})` 均对应原图中的一条真实有效依赖边；
  - 抽样通过 `host.boot()` 执行，验证零副作用（0 个 `create`/`execute` 被触发，`host.phase() === "stopped"`）。

### 3.6 缺依赖与错误优先级属性
- 在随机 DAG 中随机删去 1~3 个提供者（区分「无同名提供者」与「存在同 `id` 异引用提供者」）：
  - 必抛 `ZeroError("MISSING_DEPENDENCY")`；
  - 若存在同 `id` 异引用提供者，错误消息必包含 `another ServiceDefinition with the same id` 及原提供插件 `id`；
  - 即使同图同时注入环，缺依赖校验仍在规划前期完成且保持零副作用。

---

## 4. 测试文件规划与退出标准

- **建议测试文件**：
  - `packages/zero/test/verification/graph/graph_property_test.ts`
- **运行命令**：
  - 常规：`bun test packages/zero/test/verification/graph`
  - 复现：`ZERO_GRAPH_SEED=<seed> bun test packages/zero/test/verification/graph`
- **退出标准**：
  - 6 组属性测试全量通过，耗时 `< 1.5s`；
  - 任意随机生成的 DAG 均满足端到端装配与逆拓扑释放不变量，任意随机环均输出合法最小闭环路径。
