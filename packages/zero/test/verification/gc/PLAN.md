# 资源释放、规模和冒烟验证

在包目录运行 `bun test test/verification/gc`。回收测试需要 Bun 的 `Bun.gc(true)`。冒烟脚本在 Bun 和 Node.js 上分别运行。

- [gc_leak_test.ts](gc_leak_test.ts) 使用弱引用和强引用对照，检查装配后、启动后、停机后、失败回滚及一万轮热插拔。另行保留插件快照、已撤销上下文、定义或活跃 Host，确认不再需要的闭包、挂载负载和 Host 可被回收。
- [scale_depth_test.ts](scale_depth_test.ts) 检查 500 个启动单元和 500 个扩展，以及长达一万节点的逆序依赖链，用于发现规模和深度方面的回归。
- [cross_runtime_smoke.ts](cross_runtime_smoke.ts) 通过公开入口验证依赖和令牌隔离、热插拔、并发停机、失败合并、取消、混合插件拒绝独立卸载与同 ID 重挂。

```bash
bun test/verification/gc/cross_runtime_smoke.ts
node --experimental-strip-types test/verification/gc/cross_runtime_smoke.ts
```

弱引用测试针对指定保留关系。用户自行保留的服务对象、依赖快照、回调和外部副作用仍由调用方负责。
