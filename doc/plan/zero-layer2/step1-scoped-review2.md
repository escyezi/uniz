# Step 1 Review 2 记录：`src/layer2/scoped/` 二次审查与架构收敛

所属总体计划：[README.md](./README.md)  
对应设计计划：[step1-scoped.md](./step1-scoped.md)  
前序审查记录：[step1-scoped-review.md](./step1-scoped-review.md)  
审查基线：`da17b5f` + `R-01` ~ `R-10` 工作区当前态  
日期：2026-12-16  
状态：已完成（`R2-01` ~ `R2-06` 全部收口并通过全量校验）

---

## 1. 审查范围与基线结论

### 1.1 审查范围
- 生产代码：[packages/zero/src/layer2/](../../../packages/zero/src/layer2/)（`index.ts`、`README.md`、`derived/{derived,index}.ts`、`scoped/{errors,validate,map,list,registry,index}.ts`）
- 架构与边界门禁：[sheriff.config.ts](../../../packages/zero/sheriff.config.ts)、[zero_dependencies_test.ts](../../../packages/zero/test/boundary/zero_dependencies_test.ts)
- 单元测试：[scoped_test.ts](../../../packages/zero/test/layer2/scoped_test.ts)、[derived_test.ts](../../../packages/zero/test/layer2/derived_test.ts)

### 1.2 实跑基线（全部收口后）
| 检查项 | 命令 / 选项 | 结果 |
| --- | --- | --- |
| 格式化 / 类型 / 架构 / Lint / 死代码 | `bun run lint` | 通过（`fmt` / `bun check` / `sheriff verify` / `oxlint` / `knip-bun` 全绿） |
| 全量测试 | `bun run test` | 通过（142 tests / 22 files，255,220 expect） |
| Layer 2 覆盖率 | `bun --cwd packages/zero test --coverage test/layer2/scoped_test.ts test/layer2/derived_test.ts` | `src/layer2/**` 全 9 文件 100.00% Funcs / 100.00% Lines |
| 严格 TS 选项探针 | `tsc --ignoreConfig --noEmit --declaration --strict --exactOptionalPropertyTypes --noUncheckedIndexedAccess --noPropertyAccessFromIndexSignature --isolatedDeclarations src/layer2/index.ts` | `src/layer2/index.ts` 0 报错 |

### 1.3 总体结论与已确认的架构收敛方向
当前实现在零外部依赖、单向分层、三步安全注册、单次读取防御与黑盒测试质量上已较为扎实。本次二次审查围绕「真实复杂度收益」与「职责正交性」达成三项关键架构收敛，并收敛出 **5 类代码/结构问题** 与 **1 组测试盲点**：

1. **移除 `deriveEach`（已确认，不纳入后续修复范围）**：
   - `deriveEach` 占 [derive.ts](../../../packages/zero/src/layer2/scoped/derive.ts) 约 325 行代码，且几乎所有链式视图复杂度（含实测发现的链式 `.version` / 读操作 `O(2^D)` 指数级递归放大与跨层过期快照 GC 维护）均来源于此；
   - 结合 `uni` 真实 `typebox@1.3.27` 工具 Schema 基准测算：25 个混合工具热身编译约 12–19 ms（`Value.Check` 单次仅 ~85 µs），而在工具数更大且确有按条编译缓存需求的具体业务 Service 中，内部维护一个约 10 行的局部 `WeakMap` 即可达到同等效果，无需在 Layer 2 内置链式 `deriveEach` 视图体系。
2. **将 `derive` 从 `ScopedMap` / `ScopedList` 解耦为独立通用原语（方向已确认）**：
   - `createDerivedValue`（[derive.ts#L110-L157](../../../packages/zero/src/layer2/scoped/derive.ts#L110-L157)）本身仅依赖版本号读取函数，与具体容器类型无关；将其抽离为面向 `Versioned`（`{ readonly version: number }`）的独立原语，可让 `ScopedMap` / `ScopedList` 回归纯粹容器，同时天然支持多源组合、级联派生以及后续 Step 2 `Pipeline` / `EventBus` 复用。
3. **保留 `ScopedMap` / `ScopedList` 的 `readonly version: number`（已确认）**：
   - `version` 是容器与独立 `derive`（及外部按需缓存）解耦的最小拉模式变更协议：实现仅 3 行、`O(1)` 零分配判变、无 `onChange` 订阅泄漏与重入风险，也无快照引用比对的空数组 ABA 问题。

---

## 2. 问题与改进清单总览（排除已决定删除的 `deriveEach`）

| 编号 | 级别 | 类别 | 位置 | 摘要 | 状态 |
| --- | --- | --- | --- | --- | --- |
| **R2-01** | **Medium** | 内存 / GC | [map.ts#L137-L158](../../../packages/zero/src/layer2/scoped/map.ts#L137-L158)、[list.ts#L78-L93](../../../packages/zero/src/layer2/scoped/list.ts#L78-L93) | 清理闭包改为仅持有可置空的 `activeEntry`（`map.ts` 通过 `target.key` 寻址），在释放、`registerDispose` 抛错及重入 `DUPLICATE_KEY` 竞争失败后立即清零 | 已完成 |
| **R2-02** | **Medium** | 架构解耦 | [derived/derived.ts](../../../packages/zero/src/layer2/derived/derived.ts)、[map.ts](../../../packages/zero/src/layer2/scoped/map.ts)、[list.ts](../../../packages/zero/src/layer2/scoped/list.ts) | 删除 `deriveEach`，并将 `derive` 从 `ScopedMap` / `ScopedList` 方法拆出为面向 `Versioned` 的独立子模块 `src/layer2/derived/`（`createDerived`） | 已完成 |
| **R2-03** | **Low** | 可维护性 | [map.ts#L57-L224](../../../packages/zero/src/layer2/scoped/map.ts#L57-L224)、[registry.ts#L184-L209](../../../packages/zero/src/layer2/scoped/registry.ts#L184-L209) | 内部工厂收敛为 `createScopedMapCore`，仅返回纯方法集与 `getSize`/`getVersion`/`registerValidated`，消除 `{ ...view }` getter 展开与双对象冗余分配 | 已完成 |
| **R2-04** | **Low** | 防御硬化 | [map.ts#L210-L223](../../../packages/zero/src/layer2/scoped/map.ts#L210-L223)、[list.ts#L67-L108](../../../packages/zero/src/layer2/scoped/list.ts#L67-L108)、[registry.ts#L191-L208](../../../packages/zero/src/layer2/scoped/registry.ts#L191-L208)、[derived.ts#L53-L82](../../../packages/zero/src/layer2/derived/derived.ts#L53-L82) | 对跨插件共享的运行时服务/派生句柄（`ScopedMap` / `AutoKeyedRegistry` / `ScopedList` / `DerivedValue`）统一 `Object.freeze` | 已完成 |
| **R2-05** | **Low** | 精简与一致性 | [map.ts#L81-L116](../../../packages/zero/src/layer2/scoped/map.ts#L81-L116)、[list.ts#L40-L65](../../../packages/zero/src/layer2/scoped/list.ts#L40-L65)、[errors.ts#L27](../../../packages/zero/src/layer2/scoped/errors.ts#L27)、[layer2/README.md#L8-L12](../../../packages/zero/src/layer2/README.md#L8-L12) | 移除冗余快照版本号字段、`ScopedError` 构造器容错 `null` options、并同步 `layer2/README.md` 与 `step1-scoped.md` 约束及 API 说明 | 已完成 |
| **R2-06** | **Medium** | 测试覆盖 | [scoped_test.ts](../../../packages/zero/test/layer2/scoped_test.ts)、[derived_test.ts](../../../packages/zero/test/layer2/derived_test.ts)、[zero_dependencies_test.ts](../../../packages/zero/test/boundary/zero_dependencies_test.ts) | 补齐独立 `derive` 用例、导出白名单、存活 `DisposeScope` 与失败注册 GC 回归、容器句柄冻结断言、及三类注册表的撤销/批次回滚 Host 集成边界 | 已完成 |

---

## 3. 问题详情与修复方案

### R2-01：清理闭包在释放或竞争失败后仍强引用 `entry` / `key` / `value`

- **位置**：[map.ts#L121-L138](../../../packages/zero/src/layer2/scoped/map.ts#L121-L138)、[list.ts#L92-L104](../../../packages/zero/src/layer2/scoped/list.ts#L92-L104)
- **根因**：
  `ScopedMap` / `ScopedList` 作为公开原语接受任意实现 `DisposeScope` 接口的对象。当前注册时传给 `scope.onDispose(...)` 的清理闭包直接捕获了 `const entry`（持有 `value`）与 `const normalizedKey`（可能为对象 key），且永不释放：
  1. 若自定义 `DisposeScope` 在 `dispose()` 后未清空内部回调数组（例如类 `AbortSignal` 适配器，以及当前单测的 `createManualScope`），只要 `scope` 自身仍存活，已卸载条目的 `entry`、`value` 和对象 `key` 都会被闭包永久钉死（实测 10 轮 `Bun.gc(true)` 后 `raw` 与 `key` 的 `WeakRef` 仍存活）。
  2. 在 `ScopedMap` 的重入竞争分支（`raced !== undefined` 抛 `DUPLICATE_KEY`）或异常 `scope` 记录回调后抛错的场景中，已挂到长生命周期 `scope` 上的无效钩子会一直持有本次失败注册的 `entry` / `key` / `value`，直至该 `scope` 最终销毁。
- **修复方案**：
  用可置空的引用变量替代独立的 `let disposed = false` 标志，在清理首次触发、`registerDispose` 抛错 `catch`、以及 `raced !== undefined` 抛错前全部清零：
  ```ts
  // map.ts 示意（list.ts 同理仅需 activeEntry）
  let activeEntry: ScopedMapEntry<K, V> | undefined = entry;
  let activeKey: K | undefined = normalizedKey;
  try {
    validatedScope.registerDispose(() => {
      const target = activeEntry;
      const targetKey = activeKey;
      activeEntry = undefined;
      activeKey = undefined;
      if (target !== undefined && store.get(targetKey!) === target) {
        store.delete(targetKey!);
        invalidateSnapshots();
      }
    });
  } catch (error) {
    activeEntry = undefined;
    activeKey = undefined;
    throw error;
  }
  if (activeEntry === undefined) {
    return;
  }
  const raced = store.get(normalizedKey);
  if (raced !== undefined) {
    activeEntry = undefined;
    activeKey = undefined;
    throw createDuplicateKeyError(normalizedKey, raced.owner, label);
  }
  ```

---

### R2-02：移除 `deriveEach`，并将 `derive` 解耦为面向 `Versioned` 的独立原语

- **位置**：[derive.ts](../../../packages/zero/src/layer2/scoped/derive.ts)、[map.ts#L188-L207](../../../packages/zero/src/layer2/scoped/map.ts#L188-L207)、[list.ts#L117-L133](../../../packages/zero/src/layer2/scoped/list.ts#L117-L133)
- **说明**：
  1. 删除 `createEntryProjectionCache`、`createDerivedMapView`、`createDerivedListView`、`ScopedMapSource`、`ScopedListSource` 以及 `ScopedMapView` / `ScopedListView` 上的 `deriveEach` 与 `derive` 方法。
  2. `map.ts` 与 `list.ts` 不再导入 `derive.ts`，保持纯粹的 `DisposeScope` 绑定容器语义，并保留 `readonly version: number`。
  3. 基于极简协议 `export interface Versioned { readonly version: number; }` 提供独立的懒派生原语（保留惰性求值、版本缓存、支持返回 `undefined`、异常不污染缓存、过期旧值随 `version` 读/重算及时释放、以及重入检测）。
- **实施前需确认的细节**：
  - 独立原语的目录落位（保留在 `src/layer2/scoped/`，还是拆成独立子模块 `src/layer2/derived/` 或 `src/layer2/versioned/`）与导出命名（如 `createDerived` / `derive`）；
  - 是否一并支持多源元组重载（如 `derive([a, b], ([a, b]) => ...)`，按各源版本号数组逐项比对）；
  - 去掉 `deriveEach` 后，`ScopedMapView<K, V>` / `ScopedListView<V>` 作为纯只读接口类型（方便消费方在函数签名上隐藏 `register` / `add`）仍建议保留。

---

### R2-03：消除 `createScopedMapInternal` 的 `{ ...view }` getter 展开与冗余构造

- **位置**：[map.ts#L155-L226](../../../packages/zero/src/layer2/scoped/map.ts#L155-L226)、[registry.ts#L180-L205](../../../packages/zero/src/layer2/scoped/registry.ts#L180-L205)
- **根因**：
  `createScopedMapInternal` 每次调用都同时创建 `view` 与 `map` 两个完整对象（`createScopedMap` 丢弃 `view`，`createAutoKeyedRegistry` 丢弃 `map`），且两处都用 `{ ...view, get size()..., get version()... }` 复用方法。对象展开在构造当下会多余调用一次 `size` / `version` getter；若未来给 `ScopedMapView` 新增其他 getter 而漏掉在两处重声明，还会被展开静默固化为初始常量值。
- **修复方案**：
  让内部工厂仅返回纯方法集合（不含 getter）与 `size`/`version` 读取函数 + `registerValidated`，由 `createScopedMap` 和 `createAutoKeyedRegistry` 各自一次性组装（并冻结）最终对象。

---

### R2-04：冻结跨插件共享的运行时句柄

- **位置**：[map.ts#L210-L223](../../../packages/zero/src/layer2/scoped/map.ts#L210-L223)、[list.ts#L81-L134](../../../packages/zero/src/layer2/scoped/list.ts#L81-L134)、[registry.ts#L187-L204](../../../packages/zero/src/layer2/scoped/registry.ts#L187-L204)、[derive.ts#L127-L156](../../../packages/zero/src/layer2/scoped/derive.ts#L127-L156)
- **说明**：
  `ScopedMap`、`AutoKeyedRegistry`、`ScopedList` 通过 `ctx.use(registry.service)` 共享给同一 `Host` 下的所有静态与动态插件。对这些仅含方法与 `readonly` getter 的实例句柄（以及 `DerivedValue`）统一 `Object.freeze(...)`，可防止任意插件误改或覆写共享方法，与 Layer 1 的 `BootContext` / `MountContext` 以及 Layer 2 的 `*RegistryDefinition` 冻结风格保持一致。

---

### R2-05：代码精简与细节一致性

1. **移除冗余快照版本号字段**（[map.ts#L56-L100](../../../packages/zero/src/layer2/scoped/map.ts#L56-L100)、[list.ts#L38-L69](../../../packages/zero/src/layer2/scoped/list.ts#L38-L69)）：
   因为 `invalidateSnapshots()` 每次变更都会同步重置快照，当前 `cachedKeysVersion` / `cachedValuesVersion` / `cachedEntriesVersion` 只可能等于 `-1` 或 `version`。改为 `cachedKeys: readonly K[] | undefined` 等可空变量，在 `invalidateSnapshots()` 置为 `undefined` 即可省掉一半内部状态字段。
2. **`ScopedError` 构造器防御 `null` options**（[errors.ts#L27](../../../packages/zero/src/layer2/scoped/errors.ts#L27)）：
   将 `if (options !== undefined)` 改为 `if (options !== undefined && options !== null)`，与 Layer 1 `ZeroError` 行为一致。
3. **同步 `layer2/README.md` 与 `sheriff.config.ts` 约束**（[layer2/README.md#L8](../../../packages/zero/src/layer2/README.md#L8)、[sheriff.config.ts#L11-L19](../../../packages/zero/sheriff.config.ts#L11-L19)）：
   - 门面 `src/layer2/index.ts`（`layer:2:facade`）仅允许重导出 `layer:2:module`，不可直接导入 `layer0`/`layer1`；
   - 子模块 `src/layer2/<module>`（`layer:2:module`）允许导入 `layer:0`、`layer:1` 及同层其他 `layer:2:module` 门面，禁止反向导入 `src/layer2/index.ts`；
   - 随 `R2-02` 落地一并更新 [layer2/README.md](../../../packages/zero/src/layer2/README.md) 与 [step1-scoped.md](../../../doc/plan/zero-layer2/step1-scoped.md) 的公开 API 说明。

---

## 4. 测试与边界缺口（R2-06）

排除 `deriveEach` 后，[scoped_test.ts](../../../packages/zero/test/layer2/scoped_test.ts) 与 [zero_dependencies_test.ts](../../../packages/zero/test/boundary/zero_dependencies_test.ts) 需补齐/调整以下验证项：

1. **存活 `DisposeScope` 的 GC 回归（对应 `R2-01`）**：
   - 保持自定义 `DisposeScope`（内部保留 hooks 数组不清空）处于存活状态，执行 `dispose()` 后用 `WeakRef` 验证 `ScopedMap` 的对象 `key` / `value` 以及 `ScopedList` 的 `value` 均可被 GC 回收；
   - 在重入 `DUPLICATE_KEY` 竞争失败且外层 `scope` 仍存活的场景下，验证失败注册的 `key` / `value` 同样可被 GC 回收。
2. **运行时句柄冻结断言（对应 `R2-04`）**：
   - 验证 `createScopedMap()`、`createScopedList()`、`AutoKeyedRegistry` 实例及 `DerivedValue` 均为 `Object.isFrozen === true`。
3. **Host 集成边界补齐**：
   - `registry.attach(revokedBoot)`（在 `register(boot)` 返回后调用）透传 `ZeroError("CONTEXT_REVOKED")`；
   - `KeyedRegistryDefinition.register(leakedCtx, ...)` 与 `ListRegistryDefinition.add(leakedCtx, ...)` 均透传 `ZeroError("CONTEXT_REVOKED")` 且不污染状态（当前 [scoped_test.ts#L1139-L1157](../../../packages/zero/test/layer2/scoped_test.ts#L1139-L1157) 仅验证了 `AutoKeyedRegistryDefinition.register`）；
   - `host.mountAll([p1, p2])` 批次中 `p2` 撞 key 失败触发回滚时，`p1` 与 `p2` 在 `KeyedRegistry` / `ListRegistry` 中的写入全部清零。
4. **移除 `deriveEach` 用例并切换至独立 `derive` 验证（对应 `R2-02`）**：
   - 清理 `deriveEach` 单测与 GC 用例；
   - 补齐独立 `derive` 对 `ScopedMap` / `ScopedList` / 自定义 `Versioned` / 级联（及多源，若启用）的懒求值、缓存命中、返回 `undefined`、抛错不污染、重入报错、变更期间不缓存过期结果与旧缓存值 GC 释放测试；
   - 同步更新 [zero_dependencies_test.ts](../../../packages/zero/test/boundary/zero_dependencies_test.ts) 的 Layer 2 公开运行时导出白名单。

---

## 5. 执行清单

- [x] 确认 `R2-02` 独立 `derive` 的模块路径（`src/layer2/derived/`）、导出命名（`createDerived`）及多源元组重载；
- [x] 实施 **R2-01**：清理闭包改为仅持有可置空的 `activeEntry`（`map.ts` 经 `target.key` 寻址），彻底释放 `entry` / `key` / `value` 强引用；
- [x] 实施 **R2-02**：移除 `deriveEach`，抽离面向 `Versioned` 的独立 `createDerived` 原语至 `src/layer2/derived/` 并解除 `map.ts` / `list.ts` 耦合；
- [x] 实施 **R2-03 / R2-04 / R2-05**：重构 `createScopedMapCore` 消除 `{ ...view }` getter 展开与冗余分配、冻结全部容器运行时句柄、精简快照缓存状态、`ScopedError` 容错 `null` options 及文档同步；
- [x] 实施 **R2-06**：补齐 `R2-01` 存活 `DisposeScope` / 竞争失败 / 异常 `onDispose` GC 回归、容器句柄冻结断言及 Host 撤销与 `mountAll` 批次回滚集成边界测试。
