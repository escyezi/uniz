# Zero 状态机检查记录

[默认与扩展用例](PLAN.md) 均已执行。详细结果及运行环境见[工作区验收报告](../../../../../doc/plan/zero-unified-plugin/REPORT.md)。

模型按 ID 执行卸载，分别验证未知 ID 返回 `false`、常驻 ID 抛出 `PLUGIN_NOT_REMOVABLE`、已重挂 ID 命中当前插件。模型还核对运行期批次提交前始终显示批前记录。另有独立生成器覆盖混合插件的初始装配和部分失败。旧版的随机测试记录可在提交 `0ca17ed` 的同一路径查看。
