# 验证聊天播报

修改[播报关联或展示](../specs/task-briefs.md)后，在仓根新开 POSIX shell，使用 Node.js 24 或更高版本。下面的用例使用临时数据库、模拟 Pi、回环地址上的假模型和内存终端。无需登记真实项目或启动个人 Host。

```sh
export HOME="$(mktemp -d)"
export NERUKO_HOME="$HOME/neruko" NERUKO_MODELS="$HOME/missing.json"
node --test --test-name-pattern 'EVT-0[678]' tests/task-briefs.test.js tests/notification-host.test.js tests/task-events-e2e.test.js tests/terminal-notifications.test.js
```

1. **核对旧库**。在[旧库测试](../tests/task-briefs.test.js)核对两份同号派发的原回报。第 27 号归属 `DEP-09`，第 28 号归属 `TRACE-01、TRACE-02`。重放后编号和原始载荷不变。将标识挪到后文或换成近似编号时，不能覆盖前两项。超过 40 项后，已展示但未回答的问题仍可查到。
2. **验证任务隔离**。在[Host 测试](../tests/notification-host.test.js)核对同项目的两个子项与另一项目的同名任务共三条。先回报阻塞和待决，再完成另一项。查看 `watchTaskBriefs().value` 中的 `key`、`reportId`、`shown`、`pending`。新事件沿用任务键，原文仍保存在 `recent` 中。重启后已读状态保持。若事件少于预期，先查[首部识别](../src/core/task-scope.js)和[事件状态](../src/core/task-events.ts)，再查[快照](../src/core/task-briefs.js)。
3. **检查慢验收**。在[慢验收测试](../tests/task-events-e2e.test.js)核对原始问题先显示，假模型返回后只更新摘要。确认通知后仍需按 `reportId` 回复。若更新丢失，检查 [Host 发布](../src/host/runtime.js)和[终端订阅](../src/terminal-session.js)。
4. **复验终端**。在[终端测试](../tests/terminal-notifications.test.js)核对回滚阅读时的警示、可见后确认、重连和草稿。用当前帧判断是否重复，逐行模式则检查输出流。回归旧协议和自主跟进时按[任务事件开发](task-events.md)操作。交付前运行 `just check-index` 和 `just check`。

## 复验全屏标题

运行 `node --test --test-name-pattern EVT-08 tests/terminal-notifications.test.js`。在 40、80 列核对整行 `#42 neruko-dev DEP-14~15 回报已部署`，各项之间只有一个半角空格。单编号 `TUI-17` 保持原样。第 34 号更新为第 35 号时，当前画面只保留一个 `TUI-13~15` 块，标题以 `#35 ` 开头。重连后再检查一次，原始回报仍可按两个编号分别查询。

## 复验摘要与排版

1. **准备隔离副本**。在已获准使用的副本中只取三条回报、对应事件、通知摘要和原任务标签。示例中第 33 号属于设计任务，第 34、35 号属于同一开发任务。先在临时库按原任务和标签登记模拟项目，参照[旧库测试](../tests/task-briefs.test.js)分别写入回报、事件和通知，保留原始编号、状态与载荷。不要把私有样本提交入仓，也不要向运行中的 Host 重投或确认。
2. **核对原文和更新**。先取 `box.notifications.briefs()`，再写入第 35 号并取第二帧。两帧应分别为 33、34 和 33、35，第二项的任务键不变，原文仍有三份。用这两帧替换[内存终端测试](../tests/terminal-notifications.test.js)临时副本中的 `snapshots` 返回值。仓内默认使用虚构标识和精简样本。
3. **比对实际画面**。运行 `node --test --test-name-pattern EVT-07 tests/terminal-notifications.test.js`。在 40 和 80 列下检查标题、正文、空行与列宽。设计完成仍无法查看 Lead 对话。第 35 号应保留当时的开发验收、未部署和物理快捷键限制。该历史回报中的按钮说明只反映当时的设计，当前操作见[拖选复制验证](terminal-selection.md)。重连后帧不变，跨两块拖到草稿时，解码测试流中的 OSC 52，正文软换行应拼回原句。
4. **检查异常路径**。分别用无模型摘要、部分测试通过、授权缺口、阻塞、失败和未答选项复验。长待决的标题在屏外时先保留未读，上翻看到标题才确认。检查 `/pending` 仍能回复。旧版终端仍能读取同一数据库，回退只需要切回原程序，不改写历史摘要。

上述用例只证明隔离回报的展示、关联和确认。用户要确认运行版本时，另按[部署流程](deploy.md)核对。
