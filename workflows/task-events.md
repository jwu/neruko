# 任务事件开发

修改 Lead 回报、任务关联、独立验收或终端通知时使用。设计判据见[任务事件与验收](../specs/task-events.md)。

## 复现两种回报

1. **准备隔离环境**。开发者在仓根用 Node.js 24 或更高版本，按[验证流程](verify.md)检查依赖。以下示例均为虚构数据。为避免读取个人模型配置，在新开的 POSIX shell 中运行 `export HOME="$(mktemp -d)"`，确认是新建目录后运行 `export NERUKO_HOME="$HOME/neruko" NERUKO_MODELS="$HOME/models.json"`。不要复制个人配置。先运行 `node --test tests/task-event.test.ts tests/task-review.test.js tests/review-queue.test.js tests/task-events-e2e.test.js`。测试使用临时目录和模拟模型。若失败，先按[故障定位步骤](#定位故障与兼容性)检查，再改动样本。
2. **建立委托**。在[端到端测试](../tests/task-events-e2e.test.js)的独立用例中用 `const { client, send, report, write, requests } = await sandbox(t)` 建立临时 Host。调用 `const id = await send('[UI-04] 调整字号并验证窄屏')`，核对模拟 Pi 收到原文并返回 `ack`。下面的两种入口分别用新用例，避免消耗同一编号或混入前一次通知。
3. **模拟本机回报**。Herdr 中的 Lead 通过本机 CLI 提交回报。下面的命令展示参数格式，会写入 `inbox.sqlite`。只在仓根、`NERUKO_HOME` 指向对应测试实例且已配置模拟模型时使用。自动测试可直接把单引号内的 JSON 字符串传给 `await report(body)`，走同一 Host 操作。预期 `requests` 增加一次，`(await client.watchNotifications()).value` 最终有一条 `completed` 通知。核对模型输入保留了未部署和未测范围。

   ```sh
   node neruko.js report neruko-dev info '{"taskId":"UI-04","eventId":"build:7","kind":"finish","result":"已调整字号","evidence":["桌面布局测试通过"],"remaining":["窄屏未测"],"deployment":"not_deployed","sequence":1}'
   ```

4. **模拟直连待决**。在[扩展测试](../tests/pi-link.test.js)中把下列参数交给 `neruko_report`，将 `id` 换成本次收到的消息编号。检查[扩展](../extensions/neruko.js)发出的帧和 [Host 接收端](../src/host/agent-link.js)的校验。成功写入连接后，在端到端用例中用 `write({ type: 'report', id, message: JSON.stringify({ taskId: id, ...event }) })` 重现该帧，`event` 取示例内层对象。核对收件箱中的 `ask` 和通知中的 `decision`。再次用同一 `id` 调用工具应失败。

   ```json
   {"id":"00000000-0000-4000-8000-000000000004","event":{"eventId":"choice:1","kind":"ask","result":"窄屏放不下标题，保留哪种布局？","options":["折行","缩小字号"]}}
   ```

5. **检查重试和回复**。原样重复步骤 3 的本机回报，应返回原回报编号，模型请求数和通知数都没有增加。通过 `report(body)` 只改 `result` 再提交应收到 `invalid_input`。回到步骤 4 的用例，把待决通知记为 `row`，调用 `await client.ackNotifications([row.id])`。未读列表应移除该项，`await client.call('pending')` 仍包含编号为 `row.reportId` 的回报。调用 `await client.call('reply', { id: row.reportId, body: '折行' })` 后再查，待决项应消失，模拟 Pi 不应收到新任务。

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

## 定位故障与兼容性

1. **沿回报路径检查**。验证者只检查隔离实例，按首个不符合预期的位置定位。不要向真实项目重发委托。

   | 现象 | 检查位置和下一步 |
   | --- | --- |
   | 发出请求后没有任务通知 | 在[投递入口](../src/host/operations.js)确认 `sent` 和 `tracked_sends`，再核对项目、任务号与回报顺序。若结果未知，按[联系条件](../specs/projects.md#联系条件)查绑定 |
   | 收件箱有记录，模型没收到请求 | 先用[解析测试](../tests/task-event.test.ts)核对[字段及限制](../specs/task-events.md#事件格式)，再查[事件入库](../src/core/task-events.ts)、[任务关联](../src/core/task-notifications.js)和 [Host 调度](../src/host/runtime.js)。区分普通进度、重复回报和未命中任务 |
   | 模型请求缺少证据或返回空答 | 在[验收队列](../src/host/review-queue.ts)核对 `task_events.state`，按[状态表](../specs/task-events.md#运行条件与待决问题)区分等待、回退和失效。在[验收测试](../tests/task-review.test.js)核对模拟服务收到的消息、结束原因和取消信号。核对[验收函数](../src/task-review.ts)未传工具和前台历史 |
   | 收到摘要但没有跟进 | 从 [Host 调度](../src/host/runtime.js)核对 `next`，再按回报编号查 `event_senders`。直连核对首次消息回执，Herdr 核对本机 CLI 继承的 `HC_TERMINAL_ID` 和原地址。不要把地址填进回报正文。检查原派发、叫停记录、绑定代次、待决项和较新的事件 |
   | 跟进未确认送达 | 用 `automatic_followups.action` 关联[操作记录](../src/host/actions.ts)，核对 `action_requests.status` 和 `dispatch_log.purpose`。在隔离实例重启 Host，检查执行中的操作转为 `unknown`，没有再次发信。保留占位，先核实原回执 |
   | 通知重复或待决未消失 | 在[终端通知](../src/terminal-notifications.js)核对展示时机和确认编号，在[收件箱](../src/core/inbox.js)核对 `reply`。重连前后分别记录未读和待决列表 |

2. **复验旧格式**。在新的隔离用例中沿用[建立委托](#复现两种回报)时的 `UI-04`，调用 `await report('[UI-04] 正在开发。')` 应保持静默。改为 `await report('[UI-04] 候选验证通过，尚未部署。\n证据：桌面布局测试通过。\n余项：窄屏未测。')` 应收到完成通知。旧文本依赖标签和措辞。旧扩展使用 `message`，新扩展只接受 `message` 和 `event` 其中一项。更新两端后再启用结构化直连回报。
3. **检查旧库**。用隔离样本核对升级前的 `reports` 和 `notifications` 仍可读取。核对任务关联表 `task_origins`、`task_events`、`direct_reports`，以及记录回报来源的 `event_senders` 和保存跟进占位的 `automatic_followups`。旧 `tracked_sends` 缺少原委托正文，不能据此补做模型验收。用 `followup_receipts` 核对跟进和回报的一次性关联。新直连回执或同终端按原任务号和跟进操作号填写的 Herdr 结构化回报，即使原任务已完成，也能回报一次新的阻塞或待决。换成原直连回执或其他终端，不能重新打开已完成的任务。Herdr 跟进操作号在投递前预留。若回报早于投递回执，先核实原操作已为 `done`，再以同一事件号和正文重试回报，不能重发跟进。核对新投递能保存原委托，旧文本伪造的直连前缀不能替代真实回执。旧版 CLI 未传终端来源，旧库中的回报也可能缺少来源记录。两者都不能凭正文恢复自主跟进权限。用纯文本模型摘要和含额外字段的 JSON 各复验一次，预期均无自动发信。
4. **记录验证范围**。在仓根运行 `node --test tests/pi-link.test.js tests/notification-host.test.js tests/terminal-notifications.test.js tests/automation.test.js`，核对旧回报、重连、已读、订阅与定时提醒。按[验证流程](verify.md)运行 `just check-index` 和 `just check`。向 Lead 回报候选、命令、结果及未测范围，区分模拟回报与真实 Herdr 联调。
