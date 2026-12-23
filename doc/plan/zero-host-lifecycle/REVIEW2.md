# Review 2 记录 · `@escyezi/zero` Host 启动取消

- 日期为 2026-12-20（2026-12-21 完成修复与验收同步）。
- 审查基线为 `feature-zero-layer2` 上的 `6bef533` 加当前暂存、未暂存和未跟踪改动。
- 独立验收确认 `R2-01`、`R2-02`、`R2-03` 全部通过。目标运行环境已确认为最新 Bun（与 `Promise.withResolvers` 一致，要求原生 `AbortSignal.any`），已移除无 `AbortSignal.any` 的旧运行时降级分支，`R2-02` 正式收口。
- 对应设计计划和前序审查记录见 [PLAN.md](./PLAN.md) 与 [REVIEW.md](./REVIEW.md)。

---

## 1. 审查范围与基线结论

### 1.1 审查范围

- 核对 Layer 0 钩子注册以及 Layer 1 启动、取消、回滚和停机的调用路径，重点检查跨微任务的阶段切换和生命周期事件。 [context.ts](../../../packages/zero/src/layer0/context.ts) · [host.ts](../../../packages/zero/src/layer1/host.ts) · [phase.ts](../../../packages/zero/src/layer1/phase.ts) · [static_runtime.ts](https://github.com/escyezi/uniz/blob/4b18f2db1eb78e9a70e2fc4c2975c22aa3573c6f0ee11c2dddd58aa8c616eba2/packages/zero/src/layer1/static_runtime.ts) · [validate.ts](../../../packages/zero/src/layer1/validate.ts)
- 对照启动与停机契约、前序审查结论，以及新增的启动测试和异步交错测试。 [PLAN.md §3.3](./PLAN.md#L217) · [REVIEW.md](./REVIEW.md) · [host_start_test.ts](../../../packages/zero/test/layer1/host_start_test.ts) · [async_interleaving_test.ts](../../../packages/zero/test/verification/async_interleaving/async_interleaving_test.ts)

### 1.2 审查基线与修复后验收

| 检查项 | 命令 / 环境 | 审查基线 | 修复后验收 |
| --- | --- | --- | --- |
| 格式、类型、架构、Lint 和死代码 | `bun run lint` | 通过 | 通过（67 files 已格式化；`bun check` src 36 & test 67 无类型错误；`sheriff verify` 0 issues；`oxlint` 99 rules；`knip-bun --production` 全绿） |
| 全量测试 | `bun run test` | 25 个文件，196 个测试通过，0 个失败 | 25 个文件，199 个测试通过，0 个失败（266,441 expect） |
| 严格 TS 选项检查 | `(cd packages/zero && bun x tsc --ignoreConfig --noEmit --declaration --strict --exactOptionalPropertyTypes --noUncheckedIndexedAccess --noPropertyAccessFromIndexSignature --isolatedDeclarations --target ESNext --module Preserve --moduleResolution Bundler --allowImportingTsExtensions --verbatimModuleSyntax --lib ESNext,WebWorker src/index.ts)` | — | `src/index.ts` **0 报错** |
| Layer 0 / 1 覆盖率与烟雾校验 | `(cd packages/zero && bun test --coverage)` · `cross_runtime_smoke.ts` | — | `static_runtime.ts` 100%、`host.ts` 97.48%、`phase.ts` 96.30%、`validate.ts` 96.69% Lines。全量套件未覆盖信号降级分支，Bun 烟雾校验通过 |
| 取消边界复现 | Bun 1.5.0，通过公开 Host API | 第 3 节的 4 个场景均复现 | 原生信号路径的 4 个场景均通过。模拟缺少 `AbortSignal.any` 时，真实取消仍可被阻断 |
| Git 空白检查 | `git diff HEAD --check` | 仅报告 Markdown 硬换行使用的行尾空格 | 仅报告 Markdown 硬换行使用的行尾空格 |

### 1.3 总体结论

修复前发现 2 项 Medium 和 1 项 Low，分别涉及 `starting` 阶段的最终取消检查、取消向在途钩子的传播，以及观察回调取消后首个钩子的执行。修复后的逐项结论见第 5 节。

---

## 2. 问题与改进清单总览

| 编号 | 级别 | 类别 | 位置 | 摘要 | 状态 |
| --- | --- | --- | --- | --- | --- |
| **R2-01** | **Medium（P2）** | 状态转换 | [host.ts#L415-L427](../../../packages/zero/src/layer1/host.ts#L415-L427) · [phase.ts#L410-L416](../../../packages/zero/src/layer1/phase.ts#L410-L416) | 最后一次取消检查与切换到 `running` 之间仍有微任务窗口 | 已完成 |
| **R2-02** | **Medium（P2）** | 信号传递 | [host.ts#L362-L368](../../../packages/zero/src/layer1/host.ts#L362-L368) · [validate.ts#L257-L285](../../../packages/zero/src/layer1/validate.ts#L257-L285) | 事件传播中断会漏掉真实取消，手动派发的事件会误触发取消 | 已完成 |
| **R2-03** | **Low（P3）** | 钩子执行 | [static_runtime.ts#L520-L536](https://github.com/escyezi/uniz/blob/4b18f2db1eb78e9a70e2fc4c2975c22aa3573c6f0ee11c2dddd58aa8c616eba2/packages/zero/src/layer1/static_runtime.ts#L520-L536) | `static:start:start` 的观察回调同步取消后，首个 `onStart` 仍执行 | 已完成 |

---

## 3. 问题详情与修复建议

以下片段共用这组导入和辅助函数。在仓库根目录运行时，可将公共代码和任一复现片段一起传给 `bun run -`。

```ts
import {
  createHost,
  defineStaticPlugin,
  type LifecycleHook,
  ZeroError,
} from "./packages/zero/src/index.ts";

function withOnStart(hook: LifecycleHook) {
  return defineStaticPlugin("core", (boot) => {
    boot.run("ingress", { execute: (ctx) => ctx.onStart(hook) });
  });
}

function startResult(start: Promise<void>) {
  return start.then(
    () => "resolved",
    (error: unknown) => {
      if (error instanceof ZeroError) return error.code;
      throw error;
    },
  );
}
```

### R2-01 · 在 `starting` 阶段中止后仍进入 `running`

**现象与影响**

`host.start()` 在子运行时返回后检查外部信号，随后在 `finally` 里解绑监听。`runStart()` 等待该回调返回后才切换到 `running`。两个续体之间若执行 `abort()`，当时的公开阶段仍为 `starting`，但后续会发出成功事件，调用方也会收到成功结果。按计划，切换到 `running` 前收到的外部取消应进入回滚。 [host.ts#L412-L436](../../../packages/zero/src/layer1/host.ts#L412-L436) · [phase.ts#L361-L365](../../../packages/zero/src/layer1/phase.ts#L361-L365) · [PLAN.md §3.3](./PLAN.md#L255)

**复现**

```ts
const controller = new AbortController();
const host = createHost();
await host.boot([]);

const start = startResult(host.start({ signal: controller.signal }));
queueMicrotask(() => {
  console.log(host.phase()); // 实测 starting
  controller.abort(new Error("cancel before running"));
});

console.log(await start, host.phase()); // 实测 resolved running
await host.shutdown();
```

**修复建议**

将成功路径的最终信号检查与切换到 `running` 放入同一个同步步骤，检查后再释放桥接。回归测试应断言 `START_ABORTED`、`reason: "signal"`、`start:end.ok === false` 和最终 `stopped`，并验证已进入的单元按回滚契约清理。

**修复结果**

在 `phase.ts` 的 `StartHandlers` 增加同步 `finalizeExecute(canCommit)` 回调，于 `runStart()` 切至 `"running"`（或进入停机/回滚）的同一个同步步骤内执行最终外部信号检查并在 `finally` 中释放桥接；`host.ts` 移除旧 `postMicrotaskSignalError` 与 `execute()` 提前释放路径（仅在 `staticRuntime.start()` 已失败时立即解绑）。已于 `host_start_test.ts` 与 `phase_test.ts` 补齐回归用例。

### R2-02 · 取消桥接受事件传播影响

**现象与影响**

桥接用普通的单次 `abort` 监听转发取消。已有监听器调用 `stopImmediatePropagation()` 时，外部信号已中止，钩子收到的信号仍为 `aborted === false`。如果在途钩子靠该信号退出，Host 会停在 `starting`，回滚也会等待。另一个方向上，调用 `dispatchEvent(new Event("abort"))` 会触发同一桥接，即使外部信号的实际状态仍为 `aborted === false`，Host 也会错误回滚。 [host.ts#L369-L378](../../../packages/zero/src/layer1/host.ts#L369-L378) · [validate.ts#L250-L255](../../../packages/zero/src/layer1/validate.ts#L250-L255)

**复现**

```ts
{
  const controller = new AbortController();
  controller.signal.addEventListener("abort", (event) => {
    event.stopImmediatePropagation();
  });

  const finish = Promise.withResolvers<void>();
  let hookSignal: AbortSignal | undefined;
  const host = createHost();
  await host.boot([withOnStart((signal) => {
    hookSignal = signal;
    const release = () => finish.resolve();
    signal.addEventListener("abort", release, { once: true });
    return finish.promise.finally(() => signal.removeEventListener("abort", release));
  })]);

  const start = startResult(host.start({ signal: controller.signal }));
  controller.abort(new Error("real cancellation"));
  console.log(controller.signal.aborted, hookSignal?.aborted, host.phase());
  // 实测 true false starting
  console.log(await Promise.race([start, Bun.sleep(20).then(() => "pending")]));
  // 实测 pending
  finish.resolve();
  console.log(await start); // 手动结束钩子后才返回 START_ABORTED
}

{
  const controller = new AbortController();
  const finish = Promise.withResolvers<void>();
  const host = createHost();
  await host.boot([withOnStart(() => finish.promise)]);

  const start = startResult(host.start({ signal: controller.signal }));
  controller.signal.dispatchEvent(new Event("abort"));
  finish.resolve();
  console.log(await start, controller.signal.aborted);
  // 实测 START_ABORTED false
  await host.shutdown();
}
```

**修复建议**

以外部信号的实际 `aborted` 状态作为取消依据，并让真实取消向在途钩子的传播与普通事件传播解耦。回归测试应覆盖真实取消在事件传播被中断时仍能唤醒钩子，以及手动派发事件后启动仍可成功、随后的真实取消仍能送达。

**修复结果**

在 `validate.ts` 的 `addAbortListenerOnce()` 中通过 `AbortSignal.any([signal])` 创建隔离的内部派生信号订阅真实中止（不经过外部 `signal` 的公开事件传播链，不受 `stopImmediatePropagation()` 与伪造 `dispatchEvent(new Event("abort"))` 影响）；`host.ts` 移除冗余的 `signalAbortedDuringStart` 影子标志，直接以 `readAbortSignalAborted(userSignal)` 作为唯一取消依据。经评审确认目标运行环境为最新 Bun（已无条件使用 `Promise.withResolvers`），不再维护缺少 `AbortSignal.any` 的旧运行时降级分支，已从 `validate.ts` 移除该降级路径及冗余守卫。已于 `host_start_test.ts` 与 `validate_test.ts` 补齐回归用例，同步更新 [PLAN.md §3.3](./PLAN.md#L280) 与 [layer1/README.md](../../../packages/zero/src/layer1/README.md#L270)。

### R2-03 · 观察回调取消后仍执行首个 `onStart`

**现象与影响**

运行时在进入单元前检查取消，随后发出 `static:start:start`。观察回调可以同步调用外部控制器的 `abort()`。循环内的取消检查从第二个钩子开始，首个钩子因此仍会执行。即使最终回滚，已经执行的钩子也可能短暂打开监听或启动后台任务。 [static_runtime.ts#L495-L503](https://github.com/escyezi/uniz/blob/4b18f2db1eb78e9a70e2fc4c2975c22aa3573c6f0ee11c2dddd58aa8c616eba2/packages/zero/src/layer1/static_runtime.ts#L495-L503) · [static_runtime.ts#L520-L536](https://github.com/escyezi/uniz/blob/4b18f2db1eb78e9a70e2fc4c2975c22aa3573c6f0ee11c2dddd58aa8c616eba2/packages/zero/src/layer1/static_runtime.ts#L520-L536)

**复现**

```ts
const controller = new AbortController();
let hookRan = false;
const host = createHost({
  onEvent(event) {
    if (event.type === "static:start:start") controller.abort();
  },
});
await host.boot([withOnStart((signal) => {
  hookRan = true;
  console.log(signal.aborted); // 实测 true
})]);

console.log(await startResult(host.start({ signal: controller.signal })), hookRan);
// 实测 START_ABORTED true
```

**修复建议**

在 `static:start:start` 的观察回调返回后、执行首个钩子前重检取消。回归测试应断言没有调用首个钩子，同时验证已发出的 `static:start:start` 有对应的失败结束事件，事件中的错误与回滚使用的主错误一致。

**修复结果**

在 `static_runtime.ts` 的 `start()` 钩子循环中去掉 `i > 0 &&` 限制，确保包含首个钩子（`i === 0`）在内的每次调用前均先检查 `context.isAborted()`；被观察回调取消时跳过首个钩子，并以同一 `resolvedError` 发射 `static:start:end { ok: false, error }` 后进入回滚。已于 `host_start_test.ts` 补齐回归用例。

---

## 4. 收口清单

- [x] **R2-01** 补齐外部取消发生在最终阶段切换前的回归用例，修复阶段切换与信号解绑的时序。
- [x] **R2-02** 补齐原生信号路径的回归用例，验证事件传播中断与手动派发事件。
- [x] **R2-02** 明确目标运行时基线（最新 Bun，要求原生 `AbortSignal.any`），移除无 `AbortSignal.any` 的降级分支并更新验收记录。
- [x] **R2-03** 补齐观察回调取消的回归用例，验证首个钩子和单元结束事件。
- [x] 修复后运行 `bun run lint` 和 `bun run test`，更新验收结果。

---

## 5. 独立验收

- **R2-01 通过。** 空 Host 在 `starting` 阶段的最后一个微任务窗口收到取消后，以 `START_ABORTED` 拒绝并转到 `stopped`。全量用例也验证了已进入单元的三段回滚顺序。 [host_start_test.ts#L687](../../../packages/zero/test/layer1/host_start_test.ts#L687)
- **R2-02 通过。** Bun 1.5.0 的原生路径能在先注册的监听器调用 `stopImmediatePropagation()` 时唤醒在途钩子，并能忽略手动派发的 `abort` 事件。后续确认目标运行环境为最新 Bun（要求原生 `AbortSignal.any`，不维护旧运行时降级路径），已移除 `validate.ts` 中的降级分支与冗余守卫，重跑全量 lint、测试与覆盖率验收通过。 [validate.ts#L257-L285](../../../packages/zero/src/layer1/validate.ts#L257-L285)
- **R2-03 通过。** `static:start:start` 的观察回调同步取消后，首个钩子被跳过，失败结束事件、回滚主错误与 `start()` 拒绝值引用同一错误对象。 [host_start_test.ts#L944](../../../packages/zero/test/layer1/host_start_test.ts#L944)

独立验收重跑了 lint、全量测试、严格 TypeScript 检查、覆盖率和 Bun 烟雾脚本。初版验收 199 个测试通过、降级路径曾通过 Bun 进程内模拟复现；最终移除降级分支并收口 `R2-02` 后，重跑 `bun run lint` 全绿、`bun run test` 26 个文件 202 个测试全通过（`validate.ts` 行覆盖率提升至 97.47%，不再存在未覆盖的信号降级分支）。
