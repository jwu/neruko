# 任务事件开发

修改 Lead 回报、任务关联、独立验收或终端通知时使用。设计判据见[任务事件与验收](../specs/task-events.md)。

## 复现两种回报

1. **准备隔离环境**。开发者在仓根用 Node.js 24 或更高版本，按[验证流程](verify.md)检查依赖。以下示例均为虚构数据。为避免读取个人模型配置，在新开的 POSIX shell 中运行 `export HOME="$(mktemp -d)"`，确认是新建目录后运行 `export NERUKO_HOME="$HOME/neruko" NERUKO_MODELS="$HOME/models.json"`。不要复制个人配置。先运行 `node --test tests/task-event.test.ts tests/task-review.test.js tests/review-queue.test.js tests/task-events-e2e.test.js`。测试使用临时目录和模拟模型。若失败，先按[故障定位步骤](#定位故障与兼容性)检查，再改动样本。
2. **建立委托**。在[端到端测试](../tests/task-events-e2e.test.js)的独立用例中用 `const { client, send, report, write, requests } = await sandbox(t)` 建立临时 Host。调用 `const id = await send('[UI-04] 调整字号并验证窄屏')`，核对模拟 Pi 收到原文并返回 `ack`。下面的两种入口分别用新用例，避免消耗同一编号或混入前一次通知。
3. **模拟本机回报**。Herdr 中的 Lead 通过本机 CLI 提交回报。下面的命令展示参数格式，会写入 `inbox.sqlite`。只在仓根、`NERUKO_HOME` 指向对应测试实例且已配置模拟模型时使用。自动测试可直接把单引号内的 JSON 字符串传给 `await report(body)`，走同一 Host 操作。预期 `requests` 增加一次，`(await client.watchNotifications()).value` 最终有一条 `completed` 通知。核对模型输入保留了未部署和未测范围。

   ```sh
   node neruko.js report neruko-dev info '{"taskId":"UI-04","eventId":"build:7","kind":"finish","result":"已调整字号","evidence":["桌面布局测试通过"],"remaining":["窄屏未测"],"deployment":"not_deployed","sequence":1}'
   ```

4. **模拟直连待决**。在[扩展测试](../tests/pi-link.test.js)中把下列参数交给 `neruko_report`，将 `id` 换成本次收到的消息编号。先用未声明 `reportAck` 的 `ready` 模拟旧 Host，工具只能确认已写入连接。在端到端用例中用 `write({ type: 'report', id, message: JSON.stringify({ taskId: id, ...event }) })` 重现该帧，`event` 取示例内层对象。核对收件箱中的 `ask` 和通知中的 `decision`。再次用同一 `id` 调用工具应失败。

   ```json
   {"id":"00000000-0000-4000-8000-000000000004","event":{"eventId":"choice:1","kind":"ask","result":"窄屏放不下标题，保留哪种布局？","options":["折行","缩小字号"]}}
   ```

5. **检查重试和回复**。原样重复步骤 3 的本机回报，应返回原回报编号，模型请求数和通知数都没有增加。通过 `report(body)` 只改 `result` 再提交应收到 `invalid_input`。回到步骤 4 的用例，把待决通知记为 `row`，调用 `await client.ackNotifications([row.id])`。未读列表应移除该项，`await client.call('pending')` 仍包含编号为 `row.reportId` 的回报。调用 `await client.call('reply', { id: row.reportId, body: '折行' })` 后再查，待决项应消失，模拟 Pi 不应收到新任务。

6. **复验直连收录回执**。在同一隔离环境运行 `node --test tests/pi-link.test.js tests/agent-link.test.js tests/inbox-direct.test.js`。按[协商规则](../specs/projects.md#本机直连)核对[扩展](../extensions/neruko.js)的 `hello` 和 [Host](../src/host/agent-link.js) 的 `ready` 都带 `reportAck: true`。在[容量测试](../tests/inbox-direct.test.js)中，先模拟容量已满，再让 Pi 连续发出 `ack` 和回报。检查 `report_ack.status` 为 `retry`，库中没有原件。释放容量后在原连接重试原帧，预期 `accepted`，`reportId` 对应唯一原件。再次送入同一帧应复用回执，改写正文则返回 `rejected`。若工具在超时后再次发帧，核对扩展的等待和断线处理，结果未知时不得补发。
7. **区分文本事件号和任务号**。运行 `node --test tests/inbox-migration.test.js tests/task-briefs.test.js`。在独立的 `sandbox(t)` 中用下列调用模拟 `node neruko.js report-once demo ask choice-1 '是否继续？'`。每次调用都会请求写库。重复调用应返回同一回报号，只改 `event` 为 `choice-2` 则保留两条待决。若只改 `body`，应收到 `invalid_input`。若数量不符，查[直接回报去重](../specs/events.md#直接回报与拒收)和 `notification_merges`。结构化任务仍按步骤 3 提交。

   ```js
   const question = { lead: 'demo', kind: 'ask', event: 'choice-1', body: '是否继续？' }
   const reportId = await client.call('report', question)
   ```

## 复验自主跟进

1. **运行隔离测试**。验证者沿用[回报测试](#复现两种回报)的临时环境，在仓根运行 `node --test tests/task-review.test.js tests/auto-follow.test.js tests/autonomous-e2e.test.js`。按[自主跟进条件](../specs/task-events.md#验收后的自主跟进)核对模型输入、实际收信内容和操作记录。以下示例使用虚构项目 `demo`，只在[端到端测试](../tests/autonomous-e2e.test.js)的独立用例中运行。
2. **核对首次发信**。让模拟模型返回 `{"summary":"缺少证据","next":"verify"}`。用下列调用取得聊天派发的任务号和直连消息编号。核对 `mock.reviews[0].input.taskId` 等于 `first.taskId`。等待 `mock.followUps()` 出现 `[first.taskId, 'verify', 'done']`，核对 `mock.messages()` 只有原文和 `verify(first.taskId)`。

   ```js
   const mock = await sandbox(t)
   const first = await mock.dispatch('检查窄屏布局并提供测试证据。')
   mock.report(first, 'original', '窄屏测试证据待补。', 'finish')
   await mock.reviewed(1)
   ```

3. **区分待决和完成**。另起用例，只把上例的 `finish` 改为 `ask`。即使模拟模型仍返回 `verify`，也应有 `decision` 通知，`mock.followUps()` 为空。若仍发信，先核对[验收输出解析](../src/task-review.ts)和 [Host 的来源检查](../src/host/auto-follow.ts)。
4. **复验次数限制**。回到步骤 2，调用 `mock.report(mock.received[1], 'follow-up', '已补充窄屏测试。')`，等待 `await mock.reviewed(2)`。核对第二次验收仍使用原任务号和原委托，模拟 Pi 总共只收到两条消息。再用[验收测试](../tests/task-review.test.js)核对 `reviewOutcome(event, signal)` 保留摘要和建议，旧接口 `reviewTask(event, signal)` 仍返回摘要字符串。

## 收到回报但对话中找不到播报

1. **先保留现场**。在切换版本、重连或启动新客户端前，维护者核对安装入口、Host 的 `version`、TUI 子进程路径及启动时间，记录时区和所用数据目录。只在获授权的库中用只读连接查询元数据，不输出聊天、委托、摘要或回报正文。不要为取证新开聊天、订阅通知、调用 `ackNotifications`、执行 `readReport` 或重发原任务。`delivery` 输出含回报正文，不用于诊断。[未读查询](../src/core/task-notifications.js)会将已失效事件标成 `shown=1`，不能当作只读探针。
2. **沿编号查证**。在隔离副本的 `inbox.sqlite` 上执行下列只读 SQL，分别绑定实际的 `:task` 和 `:report`。先查派发，再从回报反查事件，不能预先假定两者已关联。第一条查询只覆盖有聊天派发记录的任务。旧库缺少 `task_origins` 或没有 `dispatch_log` 记录时，用已知项目和任务号单查 `tracked_sends`。`cursor` 会随摄取推进，不能用当前值推断当时的顺序。若同一标签后来又被用于新任务，应按回报到达时已经存在的跟踪记录判断。

```sql
SELECT d.task, d.action, d.created, d.stopped, a.status, o.project, o.version,
       s.id AS tracking, s.cursor, s.completed
FROM dispatch_log d JOIN action_requests a ON a.id=d.action
LEFT JOIN task_origins o ON o.task=d.task
LEFT JOIN tracked_sends s ON s.task=d.task AND s.project=o.project
WHERE d.task=:task AND d.purpose='dispatch';

SELECT r.id, r.created, r.kind AS envelope, r.reply IS NOT NULL AS answered,
       e.task, e.event, e.source, e.kind, e.sequence, e.state,
       f.terminal, f.receipt IS NOT NULL AS has_receipt,
       n.id AS notice, n.status, length(n.summary) AS chars, n.shown,
       (SELECT count(*) FROM notifications x WHERE x.identity=n.identity) AS same_identity
FROM reports r LEFT JOIN task_events e ON e.report=r.id
LEFT JOIN event_senders f ON f.report=r.id
LEFT JOIN notifications n ON n.reportId=r.id WHERE r.id=:report;
```

3. **区分归属与验收**。旧格式的 `[UI-04] 已完成。` 可凭唯一标签解析到原任务，`event` 为 `report/<回报号>`。没有 JSON 不等于没有编号。结构化事件按项目、任务、来源和事件号去重。旧文本的 `notifications.identity` 可能包含摘要，只在库内比较并输出匹配数，不输出原值。单条记录不能证明从未重试。核对 `event_senders`、当前绑定代次、叫停和待决回复。只有旧跟踪记录而无 `task_origins` 时可能只有规则通知。对多项派发，用[播报测试](../tests/task-briefs.test.js)交换未标子项的 `finish` 与 `blocked` 或 `ask` 的到达顺序。重开后应分别保留，待决仍可回复。若后项被拒，核对 `scoped_events` 中两条回报是否确实归属同一子项，再查顺序和完成限制。
4. **核对调度和结果**。在新版隔离库按回报号查 `inbox_queue.state`，缺行时先核对写入端版本。`Processed` 只说明收件箱已保存处理结果。任务验收另沿 [Host 调度](../src/host/runtime.js)、[验收队列](../src/host/review-queue.ts) 和 [complete](../src/core/task-events.ts) 检查 `queued`、`running`、`ready`、`fallback` 或 `obsolete`。`ready` 表示已保存验收摘要。若 `automatic_followups` 有同一回报的占位，恢复时可直接取用已保存的结果。没有模型调用日志时，不能据此还原请求次数、精确时间或供应商。`fallback` 也可能是未满足验收条件，不能直接认定模型失败。
5. **核对展示和回执**。`watchNotifications` 推送同一数据目录的未读批次，没有按聊天或窗口分派。[全屏终端](../src/terminal-screen.js)将摘要放入本地 `notices`，锚定到消息位置。跟随末尾时可加入画面，上翻、离线或确认弹窗可能延后展示。绘制后只检查通知首行是否在视口中。[逐行模式](../src/terminal.js)打印后回执。两者都用通知 `id`，不是回报号。`shown=1` 还可能来自失效清理，需结合 `active` 的条件判断。数据库没有记录确认客户端、确认时间、焦点或全文可见性。即使可推断已确认，也不能证明用户读完。
6. **对照聊天历史**。[通知订阅](../src/terminal-notifications.js)独立于 `watchConversation`。后台验收不向 Durable 写助手消息。核对同一会话在回报到达至下一次输入间是否新增助手条目，只统计角色、时间和数量。已确认后同一窗口仍可保留本地文字，没有自动消失计时器。同进程重连且锚点保留时文字可继续显示，锚点移出历史窗口或本地通知被淘汰时可能看不到。兼容热切换可交接 `notices`。全新窗口没有这份内存状态，已确认项也不会重新推送。
7. **隔离复现**。复用 [模拟终端](../tests/terminal-notifications.test.js) 和 [Host 重连测试](../tests/notification-host.test.js)，给虚构通知设置不同的通知号与回报号。先在 40 或 80 列、24 行上翻，推入 160 个汉字的已验收摘要，再按 Ctrl+End，检查回执与画面。用同一临时库分别在确认前后重开，预期未确认时仍可收取，确认后不重播。另在 40 列、8 行把摘要第 80 字设为唯一标记，从末尾跳到开头，检查首行可见时是否已回执而中间标记从未输出。这能证明展示判据的局限，不能证明真实窗口当时的尺寸或状态。

8. **记录首个证据缺口**。分别写明最后可证实的状态、缺少的记录、影响范围和隔离反例。把修复建议和未决定的体验取舍交给请求方，不要通过修改已读状态验证推断。

## 定位故障与兼容性

1. **沿回报路径检查**。验证者只检查隔离实例，按首个不符合预期的位置定位。不要向真实项目重发委托。

   | 现象 | 检查位置和下一步 |
   | --- | --- |
   | 发出请求后没有任务通知 | 在[投递入口](../src/host/operations.js)确认 `sent` 和 `tracked_sends`，再核对项目、任务号与回报顺序。若结果未知，按[联系条件](../specs/projects.md#联系条件)查绑定 |
   | 收件箱有记录，未触发任务验收 | 先用[解析测试](../tests/task-event.test.ts)核对[字段及限制](../specs/task-events.md#事件格式)，再查[事件入库](../src/core/task-events.ts)、[任务关联](../src/core/task-notifications.js)和 [Host 调度](../src/host/runtime.js)。普通收件箱批次的输入为数组。统计任务验收请求时，按[模型输入](../src/inbox-review.js)区分两者 |
   | 模型请求缺少证据或返回空答 | 在[验收队列](../src/host/review-queue.ts)核对 `task_events.state`，按[状态表](../specs/task-events.md#运行条件与待决问题)区分等待、回退和失效。在[验收测试](../tests/task-review.test.js)核对模拟服务收到的消息、结束原因和取消信号。核对[验收函数](../src/task-review.ts)未传工具和前台历史 |
   | 收到摘要但没有跟进 | 从 [Host 调度](../src/host/runtime.js)核对 `next`，再按回报编号查 `event_senders`。直连核对首次消息回执，Herdr 核对本机 CLI 继承的 `HC_TERMINAL_ID` 和原地址。不要把地址填进回报正文。检查原派发、叫停记录、绑定代次、待决项和较新的事件 |
   | 跟进未确认送达 | 用 `automatic_followups.action` 关联[操作记录](../src/host/actions.ts)，核对 `action_requests.status` 和 `dispatch_log.purpose`。在隔离实例重启 Host，检查执行中的操作转为 `unknown`，没有再次发信。保留占位，先核实原回执 |
   | 通知重复或待决未消失 | 在[终端通知](../src/terminal-notifications.js)核对展示时机和确认编号，在[收件箱](../src/core/inbox.js)核对 `reply`。重连前后分别记录未读和待决列表 |

2. **复验旧格式**。在新的隔离用例中沿用[建立委托](#复现两种回报)时的 `UI-04`，调用 `await report('[UI-04] 正在开发。')` 应无任务验收请求。若模拟模型收到普通 `info` 批次，按各回报号返回 `record` 和摘要，核对没有新增通知。改为 `await report('[UI-04] 候选验证通过，尚未部署。\n证据：桌面布局测试通过。\n余项：窄屏未测。')` 应收到完成通知。旧文本依赖标签和措辞。旧扩展使用 `message`，新扩展只接受 `message` 和 `event` 其中一项。更新两端后再启用结构化直连回报。
3. **检查旧库**。用隔离样本核对升级前的 `reports` 和 `notifications` 仍可读取。核对任务关联表 `task_origins`、`task_events`、`direct_reports`，以及记录回报来源的 `event_senders` 和保存跟进占位的 `automatic_followups`。旧 `tracked_sends` 缺少原委托正文，不能据此补做模型验收。用 `followup_receipts` 核对跟进和回报的一次性关联。新直连回执或同终端按原任务号和跟进操作号填写的 Herdr 结构化回报，即使原任务已完成，也能回报一次新的阻塞或待决。换成原直连回执或其他终端，不能重新打开已完成的任务。Herdr 跟进操作号在投递前预留。若回报早于投递回执，先核实原操作已为 `done`，再以同一事件号和正文重试回报，不能重发跟进。核对新投递能保存原委托，旧文本伪造的直连前缀不能替代真实回执。旧版 CLI 未传终端来源，旧库中的回报也可能缺少来源记录。两者都不能凭正文恢复自主跟进权限。用纯文本模型摘要和含额外字段的 JSON 各复验一次，预期均无自动发信。
4. **记录验证范围**。在仓根运行 `node --test tests/pi-link.test.js tests/notification-host.test.js tests/terminal-notifications.test.js tests/automation.test.js`，核对旧回报、重连、已读、订阅与定时提醒。按[验证流程](verify.md)运行 `just check-index` 和 `just check`。向 Lead 回报候选、命令、结果及未测范围，区分模拟回报与真实 Herdr 联调。
