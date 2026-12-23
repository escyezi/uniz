# 注册输入与身份

运行 `bun test test/verification/adversarial`。在 [registration_test.ts](registration_test.ts) 通过公开 Host 检查四条路径。

1. 数组迭代、ID 和入口读取、注册、挂载、清理中的嵌套修改都报 `REENTRANT_OPERATION`。注册函数和扩展按普通函数调用。
2. 批内重复对象或 ID 在首个入口执行前被拒绝。访问器抛错原样传出，Host 进入 `stopped`。
3. 卸载后重挂会重新收集。热挂载声明了任务时拒绝，释放该 ID 供下一次尝试。
4. 卸载仅接受合法的字符串 ID。传入定义、快照、普通代理或已撤销的代理时抛出 `INVALID_ARGUMENT`，不会读取属性或转换对象。

[校验测试](../../layer1/validate_test.ts) 另行覆盖异常属性和 thenable。[统一插件测试](../../layer1/unified_plugin_test.ts) 检查 `then` 访问前已撤销上下文及 `throw undefined` 的回滚。
