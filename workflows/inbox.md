# 收件箱走查与复验

复验[收件箱实现](../specs/inbox.md)时，使用临时目录、回环模型和投递替身。原件、摘要和工具参数可能含私人信息，不把个人库、原始消息或真实外部操作用作测试。

## 复验现有行为

1. **准备隔离环境**。验证者在仓根按[验证流程](verify.md)核对候选和 Node.js 版本，使用 Node.js 24 或更高版本。下列测试写临时数据库，Webhook 测试绑定本机回环端口。无需替换参数，不连接真实项目、个人数据库或模型。若环境禁止监听端口，单列未测项，继续核对不依赖端口的测试。
2. **核对接收结果**。运行 `node --test tests/automation.test.js`。对照[订阅样本](../tests/automation.test.js)和[实现](../src/core/automation.js)，在样本的临时 `box` 中按下列顺序核对调用。虚构项目 `demo` 和 `other` 均已登记并订阅 `ci.failed` 为 `ask`。若数量不符，先核对项目和主题，再查来源 ID、订阅是否仍有效及事务是否提交。

   ```js
   const sample = { topic: 'ci.failed', id: 'build-17', body: '构建失败' }
   box.emit({ ...sample, project: 'demo' }).status   // accepted
   box.emit({ ...sample, project: 'demo' }).status   // duplicate
   box.emit({ ...sample, project: 'other' }).status  // accepted
   box.pending().map(row => row.lead)               // ['demo', 'other']
   ```

3. **区分展示与决定**。运行 `node --test tests/task-briefs.test.js tests/terminal-notifications.test.js`。对照[播报测试](../tests/task-briefs.test.js)中的 `box.notifications.acknowledge([row.id])` 和 `box.reply(question.reportId, '不用部署')`。已展示的待决项超出历史窗口后仍可见，答复后移出待决列表。若提前消失，分别查[通知编号](../src/core/task-notifications.js)、[回报编号和回复](../src/core/inbox.js)及事件有效性。
4. **核对验收恢复**。运行 `node --test tests/review-queue.test.js tests/auto-follow.test.js tests/task-events-e2e.test.js`。按[任务事件开发](task-events.md)核对[队列](../src/host/review-queue.ts)的重启恢复、回退摘要及[跟进占位](../src/host/auto-follow.ts)。若模型重新请求，分开计数模型调用和外部投递，按原操作号查回执。不得用真实补发验证未知结果。

## 验证接收和恢复

1. **准备环境**。在仓根按[验证流程](verify.md)运行以下命令。测试自行创建临时数据库及回环服务。不要把测试事件发给运行中的个人 Host。

   ```sh
   node --test tests/inbox-*.test.js tests/delivery-*.test.js tests/automation.test.js tests/agent-link.test.js tests/pi-link.test.js tests/task-briefs.test.js tests/task-events-e2e.test.js tests/auto-follow.test.js
   just check-index
   just check
   ```

2. **复验迁移**。用[旧表夹具](../tests/inbox-migration.test.js)核对原件、答复、直连回执、订阅和定时器。用旧版 `ede6611` 的独立归档和新版轮流打开同一个临时库。先由旧版写入历史，新版接收两条并只完成一条，切回旧版读写及触发定时器，再开新版。只应认领新版剩余一条。核对 `PRAGMA integrity_check` 和 `PRAGMA foreign_key_check`。回退保留附加表，不清空游标和尝试，不手工把旧回报插入队列。
3. **复验回执**。重开后按原键重投，核对同号同文、异文和无号同文。检查[直连回执](../tests/inbox-direct.test.js)及[来源接入](../tests/inbox-receive.test.js)中的拒收、隔离、超时和新旧兼容。多项派发交换无子项完成、阻塞和待决的顺序，确认各自保留。用有明确同项依据的完成作对照。
4. **复验中断**。[队列测试](../tests/delivery-queue.test.js)使用独立连接、过期租约和迟到令牌。按[后台消费者测试](../tests/inbox-worker.test.js)只交回一部分有效结果，检查丢失、重复和越界编号，复查安排写入后故意抛错，核对另一连接看不到中间状态。模拟重开后到期，确认只有一条通知。对照[自主跟进](../tests/auto-follow.test.js)和[操作回执](../tests/inbox-receipts.test.js)检查已发未确认场景，缺少证据时不能再调用发送端。
5. **复验负载**。[隔离负载](../tests/delivery-load.test.js)以模拟时钟送入 A 的 10000 条和 B 的 1 条，重开后首批 A 两条、B 一条。每分钟接收 100、消费 60，三分钟积压 40、80、120，最老等待 119999 毫秒，第三分钟出现增长告警。继续等待到五分钟出现超时，清空后消失。容量已满时连续两分钟各释放 60 个位置、尝试 100 次，各拒收 40 次。以上是确定性模拟，不能据此推算模型吞吐量。另在回环模型返回 503 后重启，挂住 A 的模型响应，验证 B 能完成且前台问答返回，再放行并核对原失败项成功。
6. **核对安装版**。按[部署](deploy.md)核对安装入口、运行 Host 和当前 TUI。在安装目录重跑上述 Node 专项，另用临时 `NERUKO_HOME` 和不可用的模型配置验证 `report-once`、`queue` 和 `delivery`。正式实例只查无正文的队列指标和版本，不向个人会话注入样本。

## 排查积压或未知回执

1. **看队列**。在同一数据目录执行 `neruko queue`，先看 `global` 和 `sources` 中的活跃积压、等待、三个速率、拒收、缺口和未知回执。没有模型也能查。未读数不能代替积压。持续增长时先检查 Host 是否常驻、服务是否可用、来源是否突发，再决定是否减少关注范围。
2. **查单项**。`failed` 列出前 50 个失败编号。仅在可信本机使用 `neruko delivery ID`，它包含原文、最近 20 次尝试、处理结果、展示、已读和决定状态。旧消息的队列状态为空。修正原因后用 `neruko retry ID` 恢复隔离项。容量不足时原件仍在失败列表，等队列有空位再恢复。无需改数据库，已处理项不会因重试再执行。`neruko readReport ID` 只记阅读，不回答问题。
3. **核对未知**。按原 action、派发、目标和会话核对传输证据。缺证据时保留未知，未经新的明确决定不补发。后台无权读取 Lead，前台需要时按[只读调查](lead-read.md)执行。不要为消除告警删除已收原件、清空操作记录或复用不同事件的编号。
