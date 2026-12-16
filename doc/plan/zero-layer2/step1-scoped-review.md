# Step 1 Review 记录：`src/layer2/scoped/` 代码与测试审查

所属总体计划：[README.md](./README.md)  
对应设计计划：[step1-scoped.md](./step1-scoped.md)  
审查基线：`da17b5f`（`wip(layer2): scoped registries`）  
日期：2026-12-16  
状态：已完成（`R-01` ~ `R-10` 全部通过 TDD 修复并验收）

---

## 1. 审查范围与结论摘要

### 1.1 审查范围
- 生产代码：[packages/zero/src/layer2/](../../../packages/zero/src/layer2/)（`index.ts`、`README.md`、`scoped/{errors,validate,derive,map,list,registry,index}.ts`）
- 架构与边界门禁：[sheriff.config.ts](../../../packages/zero/sheriff.config.ts)、[zero_dependencies_test.ts](../../../packages/zero/test/boundary/zero_dependencies_test.ts)
- 单元测试：[scoped_test.ts](../../../packages/zero/test/layer2/scoped_test.ts)

### 1.2 基线检查与修复后验收对比
| 检查项 | 命令 / 选项 | 修复前基线（`da17b5f`） | 修复后验收 |
| --- | --- | --- | --- |
| 格式化 / 类型 / 架构 / Lint / 死代码 | `bun run lint` | 通过 | 通过（`fmt` / `bun check` / `sheriff verify` / `oxlint` / `knip-bun` 全绿） |
| 全量测试 | `bun run test` | 通过（129 tests / 21 files） | 通过（137 tests / 21 files，255,148 expect） |
| `layer2/scoped` 单测覆盖率 | `bun --cwd packages/zero test --coverage test/layer2/scoped_test.ts` | `derive.ts` 78.05% Funcs / 95.13% Lines；`list.ts` 80.00% Funcs / 94.03% Lines | `src/layer2/**` 全文件 **100.00% Funcs / 100.00% Lines**（19 tests / 3,366 expect） |
| 严格 TS 选项探针（Layer 2） | `tsc --noEmit --strict --exactOptionalPropertyTypes --noUncheckedIndexedAccess --noPropertyAccessFromIndexSignature --isolatedDeclarations` | `noPropertyAccessFromIndexSignature` 报 7 处 `Record<string, unknown>` 点访问 | `src/layer2/index.ts` 全选项 **0 报错** |

### 1.3 总体结论
整体设计清晰、边界克制，完全满足零外部依赖、仅消费 `layer0` 公开门面、单令牌无状态蓝图与多 `Host` 隔离约束。审查识别出的 **4 处功能/内存/类型缺陷**、**5 项结构/性能/架构优化点** 与 **4 类测试覆盖缺口** 均已按 TDD 逐项修复并收口验证，未破坏任何公开 API 契约。

---

## 2. 问题与优化清单总览

| 编号 | 级别 | 类别 | 位置 | 摘要 | 状态 |
| --- | --- | --- | --- | --- | --- |
| **R-01** | **High** | 正确性 | [derive.ts](../../../packages/zero/src/layer2/scoped/derive.ts#L371-L386)、[derive.ts](../../../packages/zero/src/layer2/scoped/derive.ts#L454-L470) | `deriveEach().derive()` 分两次调用 `view.values()` 与 `view.entries()`，projector 变更源容器时会传入撕裂快照 | 已完成 |
| **R-02** | **High** | 正确性 | [map.ts](../../../packages/zero/src/layer2/scoped/map.ts#L102-L143)、[list.ts](../../../packages/zero/src/layer2/scoped/list.ts#L82-L106) | 自定义 `DisposeScope.onDispose` 若同步立即执行清理钩子会永久泄漏条目；重入注册同 key 会静默覆盖已有条目 | 已完成 |
| **R-03** | **Medium** | 内存 / GC | [derive.ts](../../../packages/zero/src/layer2/scoped/derive.ts#L110-L157)、[derive.ts](../../../packages/zero/src/layer2/scoped/derive.ts#L159-L478) | 链式 `deriveEach` 上游、`ScopedList.deriveEach`、`size`/`version` getter 与 `DerivedValue` 存在过期快照滞留强引用 | 已完成 |
| **R-04** | **Medium** | 类型安全 | [registry.ts](../../../packages/zero/src/layer2/scoped/registry.ts#L33-L46)、[registry.ts](../../../packages/zero/src/layer2/scoped/registry.ts#L213-L232) | `defineKeyedRegistry` 传入带共享字段（如 `label`）的非字面量 options 且 `keyOf` 类型不匹配或可选时，静默退化到显式 key 重载导致编译期与运行期分裂 | 已完成 |
| **R-05** | **Medium-Low** | 性能 | [list.ts](../../../packages/zero/src/layer2/scoped/list.ts#L34-L106) | `ScopedList` 使用数组 `indexOf` + `splice`，LIFO 停机退化为 $O(N^2)$；改用 `Set<ScopedEntry<V>>` 可降至 $O(1)$ | 已完成 |
| **R-06** | **Medium-Low** | 可维护性 | [derive.ts](../../../packages/zero/src/layer2/scoped/derive.ts#L159-L478) | `createDerivedMapView` 与 `createDerivedListView` 存在约 90 行重复的 `WeakMap`/重入/快照缓存逻辑，已引发实现漂移 | 已完成 |
| **R-07** | **Low** | 细节一致性 | [map.ts](../../../packages/zero/src/layer2/scoped/map.ts)、[list.ts](../../../packages/zero/src/layer2/scoped/list.ts)、[errors.ts](../../../packages/zero/src/layer2/scoped/errors.ts)、[registry.ts](../../../packages/zero/src/layer2/scoped/registry.ts) | 空快照复用、`getValues` 双数组分配、`ScopedError` 单次读取与 `declare readonly` 可选属性、`derive()` 报错上下文名称、`-0` key 规范化、`attach` 避免重复校验 | 已完成 |
| **R-08** | **Low** | 架构门禁 | [sheriff.config.ts](../../../packages/zero/sheriff.config.ts#L11-L19) | `src/layer2` 与 `src/layer2/<module>` 拆分为 `layer:2:facade` / `layer:2:module`，禁止子模块反向导入门面或包根绕过门面 | 已完成 |
| **R-09** | **Low** | 严格 TS | [map.ts](../../../packages/zero/src/layer2/scoped/map.ts#L237)、[registry.ts](../../../packages/zero/src/layer2/scoped/registry.ts#L149-L236)、[validate.ts](../../../packages/zero/src/layer2/scoped/validate.ts#L78-L79) | 7 处 `Record<string, unknown>` 点访问改为下标访问，全面兼容 `--noPropertyAccessFromIndexSignature` | 已完成 |
| **R-10** | **Medium** | 测试覆盖 | [scoped_test.ts](../../../packages/zero/test/layer2/scoped_test.ts) | 补齐未覆盖路径至 100%、GC `WeakRef` 回收测试、编译期类型契约断言与全部边界回归用例 | 已完成 |

---

## 3. 缺陷与边界问题详解

### R-01：`deriveEach().derive()` 在 projector 变更源容器时可能产生撕裂快照

- **位置**：[derive.ts#L297-L310](../../../packages/zero/src/layer2/scoped/derive.ts#L297-L310)（Map 派生视图）、[derive.ts#L426-L439](../../../packages/zero/src/layer2/scoped/derive.ts#L426-L439)（List 派生视图）
- **根因**：
  ```ts
  return createDerivedValue(
    () => view.version,
    () => fn(view.values(), view.entries()),
  );
  ```
  当 `deriveEach` 的 `projector` 在计算过程中变更了源容器（`source.version !== startVersion`）：
  1. `view.values()` 调用 `computeSnapshots()`，返回 v1 的 `values` 且因版本已变更不写入快照缓存；
  2. `view.entries()` 再次调用 `computeSnapshots()`，此时读取到 v2 并返回 v2 的 `entries`；
  3. 最终 `fn(values, entries)` 收到来自不同版本的 `values` 与 `entries`（长度与元素均可能不匹配）。
  即使在无副作用的常规路径下，该写法也会触发两次 `computeSnapshots()` 调用。
- **修复方案**：在 `derive()` 的计算闭包内只调用一次 `computeSnapshots()`：
  ```ts
  return createDerivedValue(
    () => source.version,
    () => {
      const snapshot = computeSnapshots();
      return fn(snapshot.values, snapshot.entries);
    },
  );
  ```

---

### R-02：`ScopedMap.register()` / `ScopedList.add()` 未防御同步执行或重入变更的 `scope.onDispose`

- **位置**：[map.ts#L97-L121](../../../packages/zero/src/layer2/scoped/map.ts#L97-L121)、[list.ts#L76-L94](../../../packages/zero/src/layer2/scoped/list.ts#L76-L94)
- **根因**：三步安全注册顺序为「校验冲突 → 挂钩 `registerDispose(cleanup)` → 写入 `store`」。Layer 1 自身的 `BootContext` / `MountContext` 不会在 `onDispose` 内同步回调或重入，但 `ScopedMap` / `ScopedList` 作为公开原语接收任意满足 `DisposeScope` 接口的对象：
  1. **同步立即清理导致条目永久泄漏**：若自定义 `DisposeScope`（例如类 `AbortSignal` 风格或测试替身）在已释放时同步立即执行传入的 `cleanup()` 而非抛错，此时 `entry` 尚未写入 `store`，`cleanup()` 判断引用不匹配直接跳过；随后 `registerDispose` 返回并继续执行 `store.set` / `store.push`，导致该条目永久滞留容器内且无任何剩余清理钩子。
  2. **重入注册导致静默覆盖**（`ScopedMap`）：若 `scope.onDispose` 内部重入向同一 `ScopedMap` 注册了相同 `key`，前置 `store.get(key)` 检查已经通过，返回后 `store.set(key, entry)` 会直接覆盖先注册成功的其他 owner 条目，违背唯一 key 不变量。
- **修复方案**：
  - 在清理闭包内维护 `let disposed = false`；`registerDispose` 返回后若 `disposed` 为 `true`，直接 `return` 不再写入 `store`；
  - 在 `ScopedMap` 写入 `store.set(key, entry)` 前再检查一次 `const raced = store.get(key)`，若已存在则抛出 `createDuplicateKeyError(key, raced.owner, label)`（此前已挂载的清理回调因 `store.get(key) !== entry` 不会误删他人条目）。

---

### R-03：`deriveEach` 链式视图、`ScopedList.deriveEach` 与 `DerivedValue` 存在过期快照滞留

- **位置**：
  - `createDerivedValue`：[derive.ts#L110-L146](../../../packages/zero/src/layer2/scoped/derive.ts#L110-L146)
  - `createDerivedMapView` 的 `derivedSource` 与 `size`/`version`：[derive.ts#L231-L248](../../../packages/zero/src/layer2/scoped/derive.ts#L231-L248)、[derive.ts#L289-L295](../../../packages/zero/src/layer2/scoped/derive.ts#L289-L295)
  - `createDerivedListView`：[derive.ts#L323-L449](../../../packages/zero/src/layer2/scoped/derive.ts#L323-L449)
- **根因**：[step1-scoped.md#L129](./step1-scoped.md#L129) 承诺「条目卸载后，`source.version` 变化，下次读取自动淘汰快照引用，已卸载条目的派生结果随 GC 自动回收」，当前实现有三处遗漏：
  1. **链式 `deriveEach` 钉死上游与 `WeakMap`**：对 `stage2 = stage1.deriveEach(...)`，条目卸载后调用 `stage2.has()` / `keys()` / `ownerOf()` / `size` / `version` 时，`stage1` 的 `derivedSource` 方法直接穿透到更底层 `source`，没有调用 `stage1` 自身的 `dropStaleSnapshots()`。结果 `stage1.cachedValues` 与 `stage1.cachedEntries` 持续强引用旧的冻结派生条目，进一步阻止 `stage2.entryCache`（以该条目为键的 `WeakMap`）回收下游派生对象。
  2. **`ScopedList.deriveEach` 缺少 `dropStaleSnapshots()`**：读取 `listView.size` / `listView.version`（以及 map 派生视图的 `size` / `version`）均不淘汰过期快照。
  3. **`createDerivedValue` 过期旧值不释放**：版本号变化后，若 `compute()` 抛错或变更了源容器（`getVersion() !== startVersion`），旧版本的 `cachedValue` 会一直保留在闭包里直到某次无变更计算成功；读取 `derived.version` 时同样不会释放过期 `cachedValue`。
- **修复方案**：
  - `createDerivedValue` 在发现 `hasCache && cachedVersion !== currentVersion`（包括准备重算前与 `version` getter 内）立即清空 `hasCache = false; cachedVersion = -1; cachedValue = undefined as R;`；
  - 在 `createDerivedMapView` 和 `createDerivedListView` 的所有只读入口（含 `size` / `version` 及 `derivedSource` 的全部方法与 getter）统一执行 `dropStaleSnapshots()`。

---

### R-04：`defineKeyedRegistry` 重载在非字面量 options 传参时可能静默退化导致类型与运行期分裂

- **位置**：[registry.ts#L37-L46](../../../packages/zero/src/layer2/scoped/registry.ts#L37-L46)、[registry.ts#L213-L232](../../../packages/zero/src/layer2/scoped/registry.ts#L213-L232)
- **根因**：`KeyedRegistryOptions` 仅声明 `{ readonly label?: string }`。当调用方将带有共享字段（如 `label`）的 options 存在变量中，且 `keyOf` 签名与 `<K, V>` 不匹配（或为可选函数）时，TypeScript 既不执行字面量多余属性检查，也不会触发弱类型检查（TS2559）：
  ```ts
  const opts = { label: "tools", keyOf: (t: Tool) => 123 }; // 返回 number 而非 string
  const reg = defineKeyedRegistry<string, Tool>("uni:tools", opts);
  ```
  - 第 1 个重载匹配失败；
  - 第 2 个重载（`options?: KeyedRegistryOptions`）匹配成功，编译期把 `reg` 推断为 `KeyedRegistryDefinition<string, Tool>`（3 参 `register(ctx, key, value)`）；
  - 运行期检测到 `rawKeyOf !== undefined`，实际返回的是 `AutoKeyedRegistryDefinition`（2 参 `register(ctx, value)`），造成编译期签名与运行期实现完全错位。
- **修复方案**：让两个选项接口互斥：
  ```ts
  export interface KeyedRegistryOptions {
    readonly label?: string;
    readonly keyOf?: undefined;
  }

  export interface AutoKeyedRegistryOptions<K, V> {
    readonly label?: string;
    readonly keyOf: (value: V) => K;
  }
  ```
  改造后，`opts` 带有错误 `keyOf` 会在两个重载同时报错；同时省略 `options`、传 `{}`、`{ label: "x" }`、`{ keyOf: undefined }` 在 `exactOptionalPropertyTypes` 下依然全部合法且与运行期分支 100% 一致。

---

## 4. 结构、性能与一致性优化项

### R-05：`ScopedList` 底层容器改用 `Set<ScopedEntry<V>>`
- **位置**：[list.ts#L34-L94](../../../packages/zero/src/layer2/scoped/list.ts#L34-L94)
- **说明**：当前卸载逻辑为 `store.indexOf(entry)` + `store.splice(index, 1)`。在最常见的 LIFO 停机或批量回滚场景中，每次卸载的是数组末尾元素，`indexOf` 需从头扫描整张数组，总耗时退化为 $O(N^2)$。
- **建议**：由于每次 `add()` 都分配一个全新冻结对象 `entry`，改用 `Set<ScopedEntry<V>>` 可严格保持插入序、继续支持重复 `value` 与同 `owner` 多次追加，同时将任意位置卸载降至 $O(1)$（`if (store.delete(entry)) invalidateSnapshots()`），直接利好后续 Step 2 的 `Pipeline` / `EventBus`。

### R-06：抽取 `derive.ts` 内部的公共 entry 投影缓存 helper
- **位置**：[derive.ts#L149-L449](../../../packages/zero/src/layer2/scoped/derive.ts#L149-L449)
- **说明**：`createDerivedMapView` 与 `createDerivedListView` 各自独立维护一套几乎完全相同的 `WeakMap`、`activeEntries` 重入检测与 `computeSnapshots()` 逻辑，约 90 行重复代码；R-01 与 R-03 的问题正是因此同步出现或遗漏。
- **建议**：在 `derive.ts` 内抽取私有 helper（例如 `createEntryProjectionCache`），统一承载 `WeakMap` 缓存、重入保护、`dropStaleSnapshots()` 与原子快照计算。

### R-07：小幅分配与细节一致性打磨
1. **空快照复用与单次数组分配**（[map.ts#L73-L95](../../../packages/zero/src/layer2/scoped/map.ts#L73-L95)、[list.ts#L49-L63](../../../packages/zero/src/layer2/scoped/list.ts#L49-L63)）：`store.size === 0` 时直接返回 `EMPTY_FROZEN`；`getValues()` 改用 `Array.from(store.values(), (e) => e.value)` 避免 `[...store.values()].map(...)` 产生两份中间数组。
2. **`ScopedError` 构造器单次读取与 ESNext 可选字段语义**（[errors.ts#L18-L41](../../../packages/zero/src/layer2/scoped/errors.ts#L18-L41)）：将 `options?.label` 与 `options?.owner` 先读入局部变量再判空，避免同一属性读取两次；同时将可选字段改为 `declare readonly label?: string` / `key?: unknown` / `owner?: string`，避免 ESNext class field 默认初始化把未传入的字段写成 `undefined` 自有属性，使 `"key" in err` / `"label" in err` 语义真实生效。
3. **`derive()` 报错上下文命名统一**（[map.ts#L179](../../../packages/zero/src/layer2/scoped/map.ts#L179)、[list.ts#L112](../../../packages/zero/src/layer2/scoped/list.ts#L112)）：目前 `map.derive` / `autoKeyedRegistry.derive` 报错前缀为 `"ScopedMap.derive()"`，而 `deriveEach` 报错前缀为 `"ScopedMapView.deriveEach()"`（`ScopedList` 同理）；统一为 `"ScopedMapView.derive()"` / `"ScopedListView.derive()"` 更一致。
4. **`ScopedMap` 的 `-0` key 规范化**（[map.ts#L106-L110](../../../packages/zero/src/layer2/scoped/map.ts#L106-L110)）：JS `Map` 会把 `-0` 规范化为 `+0`，当前 `map.keys()` 返回 `+0` 而 `map.entries()[0].key` 保留 `-0`；可按需做 `Object.is(key, -0) ? (0 as K) : key` 对齐（极低优先级）。
5. **`defineKeyedRegistry` 避免重复校验 `label`**（[registry.ts#L278](../../../packages/zero/src/layer2/scoped/registry.ts#L278)）：显式 key 分支的 `attach` 可直接调用同文件已导入的 `createScopedMapInternal<K, V>(label).map`。

### R-08：Sheriff Layer 2 门面与子模块标签细分（可选）
- **位置**：[sheriff.config.ts#L11-L18](../../../packages/zero/sheriff.config.ts#L11-L18)
- **说明**：当前 `"src/layer2"` 与 `"src/layer2/<module>"` 共用 `"layer:2"` 标签且 `"layer:2": ["layer:0", "layer:1", "layer:2"]`。随着 Step 2 引入更多子模块，这无法在架构规则层拦截两类越界：
  - `src/layer2/<module>/*` 反向导入 `src/layer2/index.ts`（门面环）；
  - `src/index.ts` 绕过 `src/layer2/index.ts` 直接导入 `src/layer2/<module>/index.ts`（目前仅靠 `zero_dependencies_test.ts` 守护）。
- **建议**：拆分为 `"src/layer2": "layer:2:facade"` 与 `"src/layer2/<module>": "layer:2:module"`，配合：
  - `public: ["layer:0", "layer:1", "layer:2:facade"]`
  - `"layer:2:facade": ["layer:2:module"]`
  - `"layer:2:module": ["layer:0", "layer:1", "layer:2:module"]`

### R-09：严格 TS `--noPropertyAccessFromIndexSignature` 兼容（可选）
- **位置**：[map.ts#L220](../../../packages/zero/src/layer2/scoped/map.ts#L220)、[registry.ts#L149](../../../packages/zero/src/layer2/scoped/registry.ts#L149)、[registry.ts#L170](../../../packages/zero/src/layer2/scoped/registry.ts#L170)、[registry.ts#L235-L236](../../../packages/zero/src/layer2/scoped/registry.ts#L235-L236)、[validate.ts#L78-L79](../../../packages/zero/src/layer2/scoped/validate.ts#L78-L79)
- **说明**：参照 [verification/PLAN.md §3.2](../../../packages/zero/test/verification/PLAN.md#L123-L130) 的严格外部消费配置探针，目前 Layer 2 仅有这 7 处对 `Record<string, unknown>` 的点访问触发 `TS4111`。若希望外部消费者直接消费源码并开启 `noPropertyAccessFromIndexSignature` 时零报错，改为下标访问（如 `record["id"]`）即可（注：Layer 1 亦有 6 处相同模式，可一并决定是否收口）。

---

## 5. 测试与验证缺口（R-10）

对照 `bun test --coverage test/layer2/scoped_test.ts` 输出以及 Layer 0/1 的验证标准，当前 [scoped_test.ts](../../../packages/zero/test/layer2/scoped_test.ts) 存在以下缺口：

### 5.1 未覆盖源码路径
| 文件 | 未覆盖行 | 缺口说明 |
| --- | --- | --- |
| [list.ts](../../../packages/zero/src/layer2/scoped/list.ts) | `67-68`、`114-115` | `ScopedList.derive()` 从未被真正调用 `.get()`（仅测试了非法参数，随后在 `deriveEach` 派生视图上调了 `.derive()`）；`ScopedList` 派生视图的 `.size` 未测试 |
| [derive.ts](../../../packages/zero/src/layer2/scoped/derive.ts) | `242-243` | 链式 `ScopedMap.deriveEach().deriveEach()` 的 `.size` 未测试 |
| [derive.ts](../../../packages/zero/src/layer2/scoped/derive.ts) | `401-405`、`418-419`、`441-444` | `ScopedList.deriveEach().deriveEach()` 链式组合及派生视图 `.size` / `.version` 完全未测试 |

### 5.2 缺失的专项验证
1. **GC / `WeakMap` 内存回收验证**：参考 [gc_leak_test.ts](../../../packages/zero/test/verification/gc/gc_leak_test.ts)，使用 `WeakRef` + `Bun.gc(true)` 实测：
   - 条目卸载后，`ScopedMap` / `ScopedList` 原值、`deriveEach` 单层派生结果、链式 `deriveEach().deriveEach()` 派生结果（在触发 `has`/`keys`/`size`/`version` 任一读取后）以及 `derive()` 旧缓存值均能被 GC 回收；
   - 高频动态插件热替换场景下 `deriveEach` 无堆内存持续增长。
2. **编译期类型契约测试**：参考 [layer0_test.ts](../../../packages/zero/test/layer0/layer0_test.ts)，补齐 `@ts-expect-error` 与精确类型推导测试：
   - `defineKeyedRegistry` 无显式泛型时的 `keyOf` 参数/返回值类型推导；
   - 显式 key 与自动提 key 两个重载的 `register` 参数个数互斥，以及非字面量错误 `keyOf` 变量的编译期拒绝（回归 R-04）；
   - `ScopedMapView` / `ScopedListView` 不暴露 `register` / `add`；
   - `ScopedError.is("DUPLICATE_KEY")` / `is("KEY_NOT_FOUND")` 类型收窄。
3. **关键边界回归用例**：
   - `deriveEach` 的 `projector` 变更源容器时，`deriveEach().derive()` 收到的 `(values, entries)` 版本一致（回归 R-01）；
   - 自定义 `DisposeScope.onDispose` 同步立即执行清理回调时不泄漏条目、重入注册同 key 时抛 `DUPLICATE_KEY` 且不覆盖既有条目（回归 R-02）；
   - 静态 `boot()` 中途失败回滚时，已写入 `defineKeyedRegistry` / `defineListRegistry` 的静态条目被完整回滚；
   - 重复 `registry.attach(boot)` 抛 `ZeroError("DUPLICATE_SERVICE")`；
   - `defineKeyedRegistry` 显式传入自定义 `{ label }` 覆盖默认 `id`；
   - `ScopedList.add()` 的一次性 getter `scope` 单次读取防御；
   - `ScopedMap<string | undefined, number>` 使用 `undefined` 作为 key 时，`require(undefined)` / 冲突报错保留 `"key" in err` 且 `err.key === undefined`。

---

## 6. 修复与验收清单

- [x] 修复 **R-01**：`deriveEach().derive()` 改为单次 `computeSnapshots()` 原子快照读取（并保留 `() => view.version` 触发上游过期快照释放）；
- [x] 修复 **R-02**：`ScopedMap.register()` / `ScopedList.add()` 防御 `onDispose` 同步清理与重入冲突；
- [x] 修复 **R-03**：补齐 `createDerivedValue`、链式 `derivedSource` 与 `size`/`version` 的过期缓存淘汰；
- [x] 修复 **R-04**：为 `KeyedRegistryOptions` 补 `readonly keyOf?: undefined` 杜绝重载静默退化（`defineKeyedRegistry` 重载与实现体无需改动）；
- [x] 优化 **R-05 / R-06 / R-07**：`ScopedList` 底层改为 `Set<ScopedEntry<V>>`，抽取 `derive.ts` 公共投影缓存 helper 并复用视图/source 闭包，收口空快照复用、单次数组分配、`ScopedError` 单次读取与 `declare readonly`、`-0` key 规范化及报错前缀统一；
- [x] 落地 **R-08 / R-09**：Sheriff 拆分 `layer:2:facade` 与 `layer:2:module`，Layer 2 全部 `Record<string, unknown>` 改为下标访问并通过全套严格 `tsc` 选项检查；
- [x] 补齐 **R-10**：`packages/zero/src/layer2/**` 全文件覆盖率达到 **100.00% Funcs / 100.00% Lines**，补充编译期类型契约、边界回归、多场景 GC 回收与 1000 次热替换压测；
- [x] 验收验证：`bun run lint`、`bun run test`（137/137）、`bun --cwd packages/zero test --coverage test/layer2/scoped_test.ts` 与严格 `tsc` 全绿，文档状态已同步为「已完成」。
