# 代码布局

| 位置 | 负责什么 |
| --- | --- |
| [neruko.js](../neruko.js) | 兼容原来的 Node 启动命令，只加载 CLI |
| [src/cli.js](../src/cli.js) | 解析命令、组装依赖、管理进程和交互循环 |
| [src/agent.js](../src/agent.js) | pi-durable 会话、模型配置和只读查询工具 |
| [src/core/](../src/core/) | 项目路由、收件箱、SQLite 事务、事件分流和定时规则 |
| [src/adapters/](../src/adapters/) | 执行 Herdr 命令、读取事件流和接收 HTTP 请求 |
| [tests/](../tests/) | Node 测试、模拟服务和隔离数据 |
| [scripts/](../scripts/) | 仓库维护脚本，不参与产品启动 |

从入口向核心传入外部能力。比如 [CLI](../src/cli.js) 将 [hc](../src/adapters/herdr.js) 传给 [收件箱](../src/core/inbox.js)，[项目路由](../src/core/projects.js) 决定何时发信，测试可直接替换命令执行器。核心模块不导入 CLI，也不直接启动外部进程。

[路径定义](../src/paths.js) 从模块位置确定仓根，默认数据仍在仓根的 `.data/`，人格仍在 `NERUKO.md`，`/self` 登记仓根。`NERUKO_HOME` 只覆盖数据目录。从其他目录调用根入口时，上述位置保持不变。检查方法见[验证流程](../workflows/verify.md)。
