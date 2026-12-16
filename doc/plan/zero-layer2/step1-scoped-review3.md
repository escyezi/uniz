# Step 1 Review 3 记录：`src/layer2/` 三次深度审查与收口

所属总体计划：[README.md](./README.md)  
对应设计计划：[step1-scoped.md](./step1-scoped.md)  
前序审查记录：[step1-scoped-review.md](./step1-scoped-review.md) / [step1-scoped-review2.md](./step1-scoped-review2.md)  
审查基线：`da17b5f` + `R-01` ~ `R-10` + `R2-01` ~ `R2-06` 工作区当前态  
日期：2026-12-17  
状态：已完成（`R3-01` ~ `R3-05` 全部按 TDD 修复并验收通过）

---

## 1. 审查范围与基线结论

### 1.1 审查范围
- 生产代码：[packages/zero/src/layer2/](../../../packages/zero/src/layer2/)（`index.ts`、`README.md`、`derived/{derived,index}.ts`、`scoped/{errors,validate,map,list,registry,index}.ts`）
- 架构与边界门禁：[sheriff.config.ts](../../../packages/zero/sheriff.config.ts)、[zero_dependencies_test.ts](../../../packages/zero/test/boundary/zero_dependencies_test.ts)
- 单元测试：[derived_test.ts](../../../packages/zero/test/layer2/derived_test.ts)、[scoped_test.ts](../../../packages/zero/test/layer2/scoped_test.ts)
- 设计文档：[README.md](./README.md)、[step1-scoped.md](./step1-scoped.md)

### 1.2 审查前基线实跑
| 检查项 | 命令 / 选项 | 审查前基线 | 修复后验收 |
| --- | --- | --- | --- |
| 格式化 / 类型 / 架构 / Lint / 死代码 | `bun run lint` | 通过（`fmt` / `bun check` / `sheriff verify` / `oxlint` / `knip-bun` 全绿） | 通过（53 files，`fmt` / `bun check` / `sheriff verify` / `oxlint` / `knip-bun` 全绿） |
| 全量测试 | `bun run test` | 通过（142 tests / 22 files） | 通过（143 tests / 22 files，255,278 expect） |
| Layer 2 覆盖率 | `bun --cwd packages/zero test --coverage test/layer2/scoped_test.ts test/layer2/derived_test.ts` | `src/layer2/**` 全 9 文件 100.00% Funcs / 100.00% Lines（24 tests / 3,438 expect） | `src/layer2/**` 全 9 文件 100.00% Funcs / 100.00% Lines（25 tests / 3,496 expect） |
| 严格 TS 选项探针 | `tsc --ignoreConfig --noEmit --declaration --strict --exactOptionalPropertyTypes --noUncheckedIndexedAccess --noPropertyAccessFromIndexSignature --isolatedDeclarations --target ESNext --module Preserve --moduleResolution Bundler --allowImportingTsExtensions --verbatimModuleSyntax --lib ESNext,WebWorker src/layer2/index.ts` | `src/layer2/index.ts` 0 报错 | `src/layer2/index.ts` 0 报错 |

### 1.3 总体结论
经过前两轮审查收口后，Layer 2 的核心不变量（零外部依赖、单向分层、`derived/` 与 `scoped/` 零导入耦合、三步安全注册、条目身份精准清理、存活 `DisposeScope` 防泄漏、`Set` $O(1)$ 卸载、句柄冻结）已相当扎实。本次对抗性深度审查进一步定位出 **4 处具体代码/类型/契约细节问题**（1 Medium、3 Low）与 **1 组测试覆盖及卫生改进项**，均将在本轮按 TDD 逐一收口；另记录 2 项面向 Step 2 的架构提醒供后续演进参考。

---

## 2. 问题与改进清单总览

| 编号 | 级别 | 类别 | 位置 | 摘要 | 状态 |
| --- | --- | --- | --- | --- | --- |
| **R3-01** | **Medium** | 类型推导 | [derived.ts#L103-L106](../../../packages/zero/src/layer2/derived/derived.ts#L103-L106)、[derived.ts#L159-L162](../../../packages/zero/src/layer2/derived/derived.ts#L159-L162) | `createDerived` 多源重载的 `const S` 对内联自定义 `Versioned` 字面量施加深度 `as const` 过度收窄，与单源重载不一致 | 已完成 |
| **R3-02** | **Low** | 边界正确性 | [derived.ts#L42-L101](../../../packages/zero/src/layer2/derived/derived.ts#L42-L101) | `createVersionedDerived` 重入守卫未覆盖 `readCurrentVersion`，`source.version` getter 形成环路时会爆栈且与 post-check 行为不对称 | 已完成 |
| **R3-03** | **Low** | 防御健壮性 | [errors.ts#L27-L34](../../../packages/zero/src/layer2/scoped/errors.ts#L27-L34)、[validate.ts#L78-L80](../../../packages/zero/src/layer2/scoped/validate.ts#L78-L80)、[registry.ts#L239-L241](../../../packages/zero/src/layer2/scoped/registry.ts#L239-L241) | `ScopedError` 传入原始值 `options` 会在 `"key" in options` 处抛引擎原生 `TypeError`；`validateScope` 与 `defineKeyedRegistry` 在前一字段非法时已读取后一字段 getter | 已完成 |
| **R3-04** | **Low** | JSDoc / 文档 | [derived.ts#L20-L26](../../../packages/zero/src/layer2/derived/derived.ts#L20-L26)、[layer2/README.md](../../../packages/zero/src/layer2/README.md)、[step1-scoped.md#L193](./step1-scoped.md#L193) | `DerivedValue.version` 补齐 `@throws {TypeError}` / `@throws {Error}`；`layer2/README.md` 补充静态启动读时机说明；同步 `step1-scoped.md` 签名 | 已完成 |
| **R3-05** | **Low** | 测试覆盖与卫生 | [derived_test.ts](../../../packages/zero/test/layer2/derived_test.ts)、[scoped_test.ts](../../../packages/zero/test/layer2/scoped_test.ts)、[test_helpers.ts](../../../packages/zero/test/layer2/test_helpers.ts) | 补齐单元素元组、多源级联、菱形依赖、`project` 内合法读 `.version` 及 `R3-01`~`R3-03` 回归用例；清理 `scoped_test.ts` 历史残留的 `derive`/`deriveEach` 断言；抽取共享 `test_helpers.ts` | 已完成 |

---

## 3. 问题详情与修复方案

### R3-01：`createDerived` 多源重载的 `const S` 导致内联对象过度收窄

- **位置**：[derived.ts#L85-L88](../../../packages/zero/src/layer2/derived/derived.ts#L85-L88)、[derived.ts#L141-L144](../../../packages/zero/src/layer2/derived/derived.ts#L141-L144)
- **根因**：
  当前多源重载签名为：
  ```ts
  export function createDerived<
    const S extends readonly [Versioned, ...Versioned[]],
    R,
  >(sources: S, project: (sources: Readonly<S>) => R): DerivedValue<R>;
  ```
  TypeScript 对带有元组约束 `extends readonly [Versioned, ...Versioned[]]` 的泛型参数**天然**按元组推导数组字面量，且回调入参通过 `Readonly<S>` 已经保证元组外层只读。额外添加 `const` 修饰符不仅多余，还会对传入元组里的内联自定义 `Versioned` 字面量做深度 `as const` 收窄：
  ```ts
  // 单源重载：编译通过
  createDerived({ version: 0, mode: "fast", tags: ["a", "b"] }, (cfg) =>
    cfg.mode === "slow" || cfg.tags.includes("c"),
  );

  // 多源重载：mode 被收窄为 "fast"，tags 被收窄为 readonly ["a", "b"]，两处均编译报错
  createDerived([map, { version: 0, mode: "fast", tags: ["a", "b"] }], ([m, cfg]) =>
    cfg.mode === "slow" || cfg.tags.includes("c"),
  );
  ```
- **修复方案**：
  将 `createMultiDerived` 与 `createDerived` 多源重载的泛型参数改为 `S extends readonly [Versioned, ...Versioned[]]`（保留 `Readonly<S>`），并同步更新 [step1-scoped.md#L193](./step1-scoped.md#L193)。

---

### R3-02：`createVersionedDerived` 重入保护未覆盖 `readCurrentVersion`

- **位置**：[derived.ts#L37-L83](../../../packages/zero/src/layer2/derived/derived.ts#L37-L83)
- **根因**：
  `computing = true` 仅在 [derived.ts#L63](../../../packages/zero/src/layer2/derived/derived.ts#L63) 执行 `compute()` 前才置位；`get()` 开头的首次 `readCurrentVersion("DerivedValue.get()")`（[derived.ts#L58](../../../packages/zero/src/layer2/derived/derived.ts#L58)）和 `get version()`（[derived.ts#L78](../../../packages/zero/src/layer2/derived/derived.ts#L78)）均无重入守卫：
  1. 若自定义 `Versioned` 对象的 `version` getter 形成环路（调用 `derived.get()` 或读取 `derived.version`），会直接触发 `RangeError: Maximum call stack size exceeded.`，而非 `Error("Reentrant derivation detected.")`；
  2. 同样的回读在 [derived.ts#L58](../../../packages/zero/src/layer2/derived/derived.ts#L58) 爆栈，在 [derived.ts#L66](../../../packages/zero/src/layer2/derived/derived.ts#L66)（`computing === true`）却抛重入错，行为不对称。
- **修复方案**：
  在 `createVersionedDerived` 内部维护独立的 `let readingVersion = false`，通过受保护的 `safeReadVersion(context)` 读取版本（若 `readingVersion` 为 `true` 立即抛出 `new Error("Reentrant derivation detected.")`，并在 `finally` 复位）：
  - 在 `get()` 开头同时检查 `if (computing || readingVersion)`；
  - 这样既拦截 `source.version -> derived.get()` 与 `source.version -> derived.version` 的全部环路，又保留 `project` 回调内合法读取 `derived.version` 的能力（执行 `compute()` 时 `readingVersion` 已复位为 `false`）。

---

### R3-03：`ScopedError` 原始值 `options` 容错与单次读取校验顺序收口

- **位置**：
  - [errors.ts#L27-L34](../../../packages/zero/src/layer2/scoped/errors.ts#L27-L34)
  - [validate.ts#L78-L80](../../../packages/zero/src/layer2/scoped/validate.ts#L78-L80)
  - [registry.ts#L239-L241](../../../packages/zero/src/layer2/scoped/registry.ts#L239-L241)
- **根因**：
  1. `ScopedError` 构造器已按 `R2-05` 容错 `null` options，但第 27 行仅判 `options !== undefined && options !== null`，若调用方在无类型约束路径传入原始值（如 `123` / `"x"` / `true`），第 32 行 `"key" in options` 会抛出引擎原生 `TypeError`；
  2. `validateScope` 在校验 `record["id"]` 合法性之前就读取了 `record["onDispose"]`；`defineKeyedRegistry` 在校验 `opts?.["label"]` 之前就读取了 `opts?.["keyOf"]`。若前一字段非法且后一字段是带副作用或抛错的 getter，会被多余触发。
- **修复方案**：
  1. `errors.ts` 第 27 行改为 `if (typeof options === "object" && options !== null)`；
  2. `validateScope` 调整为先单次读取并校验 `record["id"]`，通过后再单次读取并校验 `record["onDispose"]`；
  3. `defineKeyedRegistry` 调整为先单次读取并校验 `opts?.["label"]`，通过后再单次读取并校验 `opts?.["keyOf"]`。

---

### R3-04：JSDoc `@throws` 补齐与静态启动读时机文档同步

- **位置**：
  - [derived.ts#L20-L21](../../../packages/zero/src/layer2/derived/derived.ts#L20-L21)
  - [layer2/README.md](../../../packages/zero/src/layer2/README.md)
  - [step1-scoped.md#L193](./step1-scoped.md#L193)
- **修复方案**：
  1. 为 `DerivedValue.version` 补充 `@throws {TypeError}`（上游返回非有限数值或非数字版本号）与 `@throws {Error}`（版本读取发生循环重入）；
  2. 在 [layer2/README.md](../../../packages/zero/src/layer2/README.md) 的 `scoped` 节补充静态启动读时机提示：在 Layer 1 依赖图中，静态 `boot.run` 贡献方不形成指向业务 Service `boot.provide` 的上游边，因此消费声明式注册表的静态 Service 应通过 `createDerived` 或运行期懒读取，不要在 `create()` 期间急切拍快照；
  3. 同步更新 [step1-scoped.md](./step1-scoped.md) 的 `createDerived` 签名与状态引用。

---

### R3-05：测试盲点补齐、历史断言清理与共享测试工具抽取

- **位置**：
  - [derived_test.ts](../../../packages/zero/test/layer2/derived_test.ts)
  - [scoped_test.ts](../../../packages/zero/test/layer2/scoped_test.ts)
  - 新增 `packages/zero/test/layer2/test_helpers.ts`
- **改进内容**：
  1. **TDD 回归测试（先红后绿）**：
     - `R3-01`：多源元组传入内联自定义 `Versioned` 字面量（含字符串与数组字段）的编译期与运行期测试；
     - `R3-02`：`source.version` getter 回读 `derived.get()`、`derived.version`、以及多源版本 getter 环路均抛出 `Error("Reentrant derivation detected.")`；同时验证 `project` 回调内部合法读取 `derived.version` 正常工作且不误报重入；
     - `R3-03`：`new ScopedError(..., 123 as never)` / `"x" as never` 原始值 `options` 容错；非法 `scope.id` 不触发 `scope.onDispose` getter、非法 `label` 不触发 `keyOf` getter。
  2. **组合行为覆盖补齐**：
     - 单元素元组 `createDerived([map], ([m]) => ...)` 的运行期缓存、版本递增与清理行为；
     - 多源 `DerivedValue` 作为上游接入下游单源/多源 `createDerived`（含上游 `compute` 期间变异源时，下游不缓存过期结果）；
     - 菱形依赖图（`root -> [left, right] -> join`）变更传播与缓存命中验证。
  3. **测试卫生收口**：
     - 清理 [scoped_test.ts#L1349-L1362](../../../packages/zero/test/layer2/scoped_test.ts#L1349-L1362) 4 条 R2-02 已删方法（`derive` / `deriveEach`）的历史残留 `@ts-expect-error`；
     - 抽取 `derived_test.ts` 与 `scoped_test.ts` 重复的 `createManualScope` 及 `WeakRef` GC 辅助函数至 `packages/zero/test/layer2/test_helpers.ts`（对齐 `test/layer1/test_helpers.ts`）。

---

## 4. 面向 Step 2 的架构提醒（非当前缺陷，留档备查）

1. **Sheriff 同层子模块环路门禁**：[sheriff.config.ts#L19](../../../packages/zero/sheriff.config.ts#L19) 当前规则为 `"layer:2:module": ["layer:0", "layer:1", "layer:2:module"]`。目前 `derived` 与 `scoped` 零互相导入不存在环路风险；当 Step 2 引入 `pipeline`（依赖 `scoped`）及后续更多子模块时，通配规则不会自动拦截两个 `layer:2:module` 间的互导循环依赖，届时应补充 `oxlint` 的 `import/no-cycle` 规则或细化子模块标签。
2. **拉模式 `DerivedValue` 空闲态缓存滞留**：插件卸载后 `ScopedMap` / `ScopedList` 会立即释放条目与快照，但未再被访问（既未调用 `.get()` 也未读取 `.version`）的 `DerivedValue` 仍会持有上一版派生结果直到下次读取。这是纯拉模式 `Versioned` 换取零订阅泄漏与零回调重入的明确权衡，在低频高内存派生场景下由业务方按需知晓即可。

---

## 5. TDD 执行与验收清单

- [x] **R3-01**：先在 `derived_test.ts` 写失败类型/单测（Red：6 处类型报错）→ 移除 `derived.ts` 多源重载 `const S` → 验收转绿；
- [x] **R3-02**：先在 `derived_test.ts` 写失败重入测试（Red：单源与多源版本环路均报 `Maximum call stack size exceeded.`）→ 在 `createVersionedDerived` 增加独立 `readingVersion` 守卫 → 验收转绿并确认 `project` 内合法读 `.version` 正常；
- [x] **R3-03**：先在 `scoped_test.ts` 写失败测试（Red：原始值 `options` 抛底层 `TypeError`、非法首字段触发后续 getter）→ 修复 `errors.ts` / `validate.ts` / `registry.ts` → 验收转绿；
- [x] **R3-04**：补齐 `DerivedValue.version` JSDoc `@throws`，更新 `packages/zero/src/layer2/README.md` 与 `doc/plan/zero-layer2/step1-scoped.md` / `README.md`；
- [x] **R3-05**：补齐 `derived_test.ts` 单元素元组、多源级联与菱形依赖测试，清理 `scoped_test.ts` 4 条历史残留断言，抽取 `test/layer2/test_helpers.ts`；
- [x] **终审验收**：复查全部变更路径复杂度与测试耦合度（零内部导入、零冗余状态），`bun run lint`、`bun run test`（143/143）、Layer 2 全 9 文件 100.00% Funcs / 100.00% Lines 及严格 `tsc` 探针全绿。
