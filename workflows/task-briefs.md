# 验证聊天播报

修改[播报关联或展示](../specs/task-briefs.md)后，在仓根新开 POSIX shell，使用 Node.js 24 或更高版本。下面的用例使用临时数据库、模拟 Pi、回环地址上的假模型和内存终端。无需登记真实项目或启动个人 Host。

```sh
export HOME="$(mktemp -d)"
export NERUKO_HOME="$HOME/neruko" NERUKO_MODELS="$HOME/missing.json"
node --test --test-name-pattern EVT-06 tests/task-briefs.test.js tests/notification-host.test.js tests/task-events-e2e.test.js tests/terminal-notifications.test.js
```

1. **核对旧库**。在[旧库测试](../tests/task-briefs.test.js)核对两份同号派发的原回报。第 27 号归属 `DEP-09`，第 28 号归属 `TRACE-01、TRACE-02`。重放后编号和原始载荷不变。将标识挪到后文或换成近似编号时，不能覆盖前两项。超过 40 项后，已展示但未回答的问题仍可查到。
2. **验证任务隔离**。在[Host 测试](../tests/notification-host.test.js)核对同项目的两个子项与另一项目的同名任务共三条。先回报阻塞和待决，再完成另一项。查看 `watchTaskBriefs().value` 中的 `key`、`reportId`、`shown`、`pending`。新事件沿用任务键，原文仍保存在 `recent` 中。重启后已读状态保持。若事件少于预期，先查[首部识别](../src/core/task-scope.js)和[事件状态](../src/core/task-events.ts)，再查[快照](../src/core/task-briefs.js)。
3. **检查慢验收**。在[慢验收测试](../tests/task-events-e2e.test.js)核对原始问题先显示，假模型返回后只更新摘要。确认通知后仍需按 `reportId` 回复。若更新丢失，检查 [Host 发布](../src/host/runtime.js)和[终端订阅](../src/terminal-session.js)。
4. **复验终端**。在[终端测试](../tests/terminal-notifications.test.js)核对回滚阅读时的警示、可见后确认、重连和草稿。用当前帧判断是否重复，逐行模式则检查输出流。回归旧协议和自主跟进时按[任务事件开发](task-events.md)操作。交付前运行 `just check-index` 和 `just check`。

上述用例只证明模拟回报的展示、关联和确认。用户要确认运行版本时，另按[部署流程](deploy.md)核对。
