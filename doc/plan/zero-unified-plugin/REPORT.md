# Zero 统一插件验收报告

[实施计划](PLAN.md) 已完成。工作区只保留统一版 [`@escyezi/zero`](../../../packages/zero/)。包名沿用旧版，公开接口已改为一次注册和按 ID 卸载。旧版调用方需要将静态、动态插件声明改写为 `{ id, register }`，不再按定义对象卸载。

## 交付

- [Layer 0](../../../packages/zero/src/layer0/README.md) 提供 `PluginRegister`、`Registrar` 与服务令牌。清单拥有插件 ID，入口只声明 `service`、`task` 和 `ext`。
- [Layer 1](../../../packages/zero/src/layer1/README.md) 接收 `PluginDefinition`。Host 收集一次，按依赖图执行单元，按插件输入顺序执行扩展，成功后发布唯一插件记录。仅纯扩展插件允许按 ID 单独卸载。
- [Layer 2](../../../packages/zero/src/layer2/README.md) 保留作用域容器、派生缓存、管道和事件总线。蓝图使用 `attach(r)`。没有增加运行时、对等或可选依赖。
- [可运行示例](../../../packages/zero/example/main.ts) 使用真实的 [core 清单](../../../packages/zero/example/core/manifest.json) 和 [counter 清单](../../../packages/zero/example/counter/manifest.json)。在仓库根运行 `bun packages/zero/example/main.ts` 后，`help` 先列出 `help,hello,ping`，计数从 1 增至 2。卸载后只剩 `help,hello`，重复卸载返回 `false`。重挂后计数从 1 开始。

## 按 ID 卸载

`boot` 返回 `Promise<void>`，`mount` 和 `mountAll` 返回 `void`，均不分配或返回挂载凭证。调用方可以用 `inspect().plugins` 查看每个插件的 `removable`。

[卸载测试](../../../packages/zero/test/layer1/unified_plugin_test.ts) 覆盖了下列结果。

- `unmount(id)` 在当前 Host 中找不到插件时返回 `false`，重复卸载也返回 `false`。
- 对常驻插件抛出 `PLUGIN_NOT_REMOVABLE`，详情含 `pluginId` 和 `operation: "unmount"`。无卸载事件、无清理，混合插件仍提供完整能力。
- 纯扩展卸载成功返回 `true`。清理抛错时，Host 尝试所有剩余钩子后报告 `DISPOSE_FAILED`，插件已摘除，允许同 ID 重挂。

## 迁移前的行为对比

对照时，旧版与提交 `0ca17ed` 中的 `packages/zero` 一致，目录树对象为 `dd4e0e073d4e704d84dd8412eb83a2e8c9bda4af776df4a03915596d61fb4791`。测试仅调用两个版本的公开入口，分别使用各自的令牌与 Host。

| 场景 | 旧版 | 统一版 |
| --- | --- | --- |
| 依赖装配、可选同名令牌隔离、缺失必填和环 | 按引用匹配，错误图不执行工厂 | 一致 |
| 正常启动、跳过启动、半启动失败、并发停机打断 | 已进入单元逆序停止，扩展随后撤下，单元最后释放 | 顺序、阶段、取消归属和停机 Promise 共享一致 |
| 停止、撤下和释放都失败 | 主因保留，阶段为 `stop / dynamic / static` | 主因与失败顺序一致，阶段为 `stop / unmount / dispose` |
| 管道、事件通知进行中卸载 | 在途使用旧快照，后续不再执行已卸载的贡献 | 一致 |
| 同一 ID 提供任务和扩展 | 拆成两个定义会触发 `DUPLICATE_PLUGIN` | 同一入口声明，快照一条，随 Host 清理 |
| 初始扩展失败 | 静态装配已成功，Host 留在 `booted`，需再停机 | `boot` 回滚失败挂载、此前挂载和单元后进入 `stopped` |
| 热挂载 B 执行时观察 A | 能看到 A 的服务写入和已挂载记录 | 能看到服务写入，快照仍保持批前列表 |
| 更换定义并沿用相同 ID 重挂 | 旧定义引用无法卸载新插件 | 使用该 ID 卸载当前插件，返回 `true` |
| 空插件与热挂载准入 | 允许空静态插件，按定义种类分流 | 空插件报 `INVALID_ARGUMENT`，热挂载含单元时报 `PLUGIN_REQUIRES_BOOT` |
| 启动单元诊断 | `provide / run`，任务名为 `runName` | `service / task`，任务名为 `taskName`，扩展不进图 |

## 合并后的检查

在仓库根目录分别使用 Bun 1.4.5 和 1.5.0 执行 `bun install --frozen-lockfile`、`bun run lint` 和 `bun run test`，均通过。统一版共 33 个测试文件、258 项测试。示例运行结果与上文一致。[冒烟脚本](../../../packages/zero/test/verification/gc/PLAN.md) 在这两个 Bun 版本和 Node.js 22.24.0 上均通过。

独立对照套件已移除。[依赖图测试](../../../packages/zero/test/verification/graph/graph_property_test.ts) 在缺少必填依赖或存在环时同时验证启动单元和扩展都未执行。[统一插件测试](../../../packages/zero/test/layer1/unified_plugin_test.ts) 新增一项集成用例，验证卸载期间管道与事件通知继续使用在途快照，后续请求不再执行已卸载的回调。

## 合并前的检查记录

复制完成、重构开始前，两个包分别通过原有 238 项测试。下表记录统一版开发完成、两个包仍独立存在时的验收结果。Bun 1.4.5 和 1.5.0 的结果相同。

| 检查 | 结果 |
| --- | --- |
| `bun install --frozen-lockfile` | 通过，锁文件可复现 |
| `bun run lint` | 格式、类型、Sheriff、oxlint、跨包测试检查和 Knip 均通过 |
| 旧版测试 | 238 项通过，30 个文件 |
| 统一版测试 | 257 项通过，33 个文件 |
| 公开接口对照测试 | 13 项通过，2 个文件 |
| 当时的工作区全套测试 | 共 508 项通过，0 项失败 |

两个版本各自的冒烟脚本均通过 Bun 1.5.0 和 Node.js 22.24.0 的验证。

## 扩展验证

合并前后均在统一版包目录使用 Bun 1.5.0 执行以下检查。

```bash
ZERO_SM_RUNS=2000 ZERO_SM_CONCURRENT_RUNS=300 ZERO_SM_EDGE_RUNS=200 bun test test/verification/state_machine --timeout=120000
ZERO_GRAPH_SAMPLES=500 bun test test/verification/graph --timeout=120000
```

[状态机](../../../packages/zero/test/verification/state_machine/PLAN.md) 的 2,000 轮随机操作、300 轮并发、200 轮边界时序和 100 组混合批次均通过。[依赖图](../../../packages/zero/test/verification/graph/PLAN.md) 六组各 500 个样本均通过。

## 回收验证与限制

早期统一插件实现使用 Bun 1.4.5 的首次整包检查中，已卸载的清理闭包偶尔仍能通过弱引用读取。重复检查时另一项容器测试也出现过类似现象，单独运行原回收套件连续五次通过。两个套件原先都在检查弱引用的同一轮任务内再次触发 GC。[共用测试工具](../../../packages/zero/test/weak_refs.ts) 现在将 GC 与读取分到不同的事件循环轮次，保留 12 次尝试上限、引用样本和强引用对照。调整后在 Bun 1.4.5 上连续五次运行统一版全套测试均通过。回收时机仍由引擎决定，测试只验证指定的引用关系。

本次重构让一个插件身份同时承担装配和扩展，减少了调用方拆分 ID 和手工补偿初始挂载失败的工作。同一 ID 重挂后，延迟执行的卸载请求会影响新挂载。调用方需要自行取消过期请求。混合插件的扩展随 Host 一起释放。批量提交只覆盖 Host 记录，服务写入可立即被其他回调读取。调用方要用作用域登记清理，外部请求和泄露给其他代码的引用无法自动撤销。本次未评估吞吐或内存性能提升，也未引入迁移层或清单加载器。
