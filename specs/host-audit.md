# Host 职责审计

本文记录第一阶段的代码边界。目标见[架构决策](adr-001.md)，迁移顺序见[开发流程](../workflows/host-migration.md)。以下「运行版」指 `05c89d0da0cddabdf60981ade9012db831031f6e`。「候选」指以它为基线、含 AUTH-18、AUTH-19 和 EVT-05 的工作区，写入本次文档前 SHA-256 为 `08e1c3c848a15ec56bf766df9bcc76ee400f4361d2f1650c76b55f407c8f6916`。源码链接指向候选，版本差异在下文单列。审计没有更换任何执行路径。

## 五个模块

### 授权与风险

- **现状**。[模型工具](../src/agent.js)的 `proposalTool` 经 [proposalContext](../src/conversation.js) 取当前唯一已进入聊天的输入与工具关联。[openActions](../src/host/actions.ts) 的 `propose` 查旧决定，调用 [prepare](../src/host/operations.js) 校验参数及目标，对最终正文执行 [actionRisk](../src/host/action-risk.ts)。绑定身份不足或风险命中时保存待确认快照。[终端](../src/terminal-decision.js)展示快照，`decideAction` 只传编号与决定。Host 原子认领并复核目标。交互 `/send` 经 `terminalAction`，独立 CLI `send` 走可信本机 RPC。后者绕过正文弹窗，不能作为模型工具入口。
- **目标**。Neruko 判断用户要做什么、哪些业务后果值得提示。Host 核对真实来源、已有授权、实际操作和资源，独立执行强制确认。TUI 展示实际影响并收集决定。真实聊天轮只证明输入来源，不能证明用户同意每个模型参数。
- **依赖与风险**。需要把每项授权绑定到可信执行点。目前没有跨 Lead 的操作约束。保留[发信风险保护](action-risk.md)，含强命令、改绑、权限、敏感外发和付费检查。候选对破坏动作改用[目标匹配](../src/host/risk-objects.ts)，仍有误报和漏报。

### 派发与跟进

- **现状**。[dispatchPolicy](../src/host/dispatch-policy.ts) 的 `begin` 保存绑定，`plan` 和 `verify` 核对原任务、项目和代次，构造跟进正文。`actions.ts` 用 `proposal_links`、`follow_up_links` 和 `dispatch_log` 关联决定与投递。[confirm](../src/host/operations.js) 经[路由](../src/host/agent-routes.js)选择直连或 Herdr，[项目登记](../src/core/projects.js)复查会话。[跟踪记录](../src/core/task-notifications.js)只在已送达后建立。`stopTask` 使后续跟进失效，无法收回已交给 Lead 的工作。
- **候选差异**。运行版由前台提出跟进。候选还由 [runtime.apply](../src/host/runtime.js) 接收后台建议。[autoFollow](../src/host/auto-follow.ts) 同时负责关联授权、生成固定正文和每任务一次的限制，投递前写入 `automatic_followups`。[Herdr 工作线程](../src/host/project-worker.js)在发现返回后再次检查。弹窗批准的一次发送、独立 CLI 和交互 `/send` 没有可供后台沿用的首发授权。
- **目标与依赖**。Neruko 选择时机、目的和所需事实。Host 依据已授权的用途、事实引用、次数和收件人构造受限请求，校验、去重并记录回执。先建立稳定任务与操作标识、可撤销权限及下游执行约束。过早放开自由正文会把补充信息变成新指令。未知投递不能自动重放。

### 事件订阅与唤醒

- **现状**。[独立来源进程](../src/host/sources.js)的 `watch` 和 `serve` 分别接入 [Herdr](../src/adapters/herdr.js) 与[回环 Webhook](../src/adapters/webhook.js)，无需聊天写入权。[automation](../src/core/automation.js) 的 `emit` 按项目和主题查订阅，以项目、主题、来源 ID 去重，事务内写入回报。`tick` 把到期提醒写为待决，漏跑多个周期只补一次。直接 [report](../src/core/inbox.js) 无需订阅。常驻 Host 的 `notify` 在回报后及定时检查时摄取结果并驱动验收队列。
- **目标与依赖**。Neruko 决定业务上关注什么、何时需要解释或提醒。Host 执行已登记的订阅、时钟、去重、唤醒与限流。先区分来源、事件编号、任务号和调度状态。`turn`、`done`、`finished` 缺少验收正文，不能触发完成结论。订阅命中也不能授予新操作。停机期间的会话状态流不能靠提醒补发机制恢复。

### 回报验收

- **现状**。[通知匹配](../src/core/task-notifications.js)借助 [reportSummary](../src/core/report-summary.js) 解释旧正文、识别结果和压缩摘要。结构化回报由 [parseTaskEvent](../src/core/task-event.ts) 校验，[taskEvents](../src/core/task-events.ts) 关联原委托、处理顺序与失效。[reviewQueue](../src/host/review-queue.ts) 串行处理同任务，跨任务最多并发两项。运行版 `reviewTask` 独立总结，候选 [reviewOutcome](../src/task-review.ts) 在同一无工具请求中多返回 `next`。无模型或超时退回原摘要。[watchBriefs](../src/terminal-notifications.js) 展示后确认已读，已读不代表批准。
- **目标与依赖**。Neruko 评价证据、区分候选和上线、决定追问或交给用户。Host 保留格式、来源、顺序、任务有效性、持久化和投递约束。需先为旧文本保留可追溯的关联与无模型降级。不能用摘要相似度认定两次回报相同，也不能把验收结论当作真实部署证明。

### 上下文与记忆

- **现状**。[openAgent](../src/agent.js) 读取人格与模型配置，配置 Durable 根会话，`harness.resume` 恢复对话。`lookup` 按视图查询本机事实。[运行时](../src/host/runtime.js) 为 `brief` 选取待决，为 `status` 再加入最近 20 条回报。[对话适配器](../src/conversation.js) 的 `visibleMessage`、`history` 和 [timeline](../src/timeline.js) 管理可见消息与分页。界面窗口不等于模型上下文。后台验收只取人格、原任务与本次回报，不读写前台历史。
- **目标与依赖**。Neruko 选择相关事实、解释偏好和更正。Host 按主体、项目、用途限制可读记录，保留来源、版本、失效和删除状态。TUI 管理草稿与阅读位置。先定义可见范围与更正顺序，再设计检索。当前[记忆来自持久化对话](conversation.md)，[长期偏好](../ROADMAP.md)仍待设计。历史消息、过期偏好和对话摘要都不能续期授权。

## 隔离审计发现

候选在临时 SQLite 中只有一个未完成任务、没有序号时，收到同项目无编号的「已完成。」会写入 `state=fallback`、`kind=finish`。后续带正确任务号的普通 `blocked` 回报返回 `invalid_input`。原因是 `match` 把唯一候选传给 `record`，缺少明确标识只会跳过模型，仍能影响终态。这是本次实测的缺口。目标将低置信度提示和任务状态分开，复现见[迁移验收](../workflows/host-migration.md#隔离复验)。

另两组隔离对照显示，同项目同主题同编号事件依次返回 `accepted`、`duplicate`。一条未答问题之后写入 20 条普通回报，`recent()` 已不包含问题，`pending()` 仍保留它。迁移时保留这两个边界。

## 两个样本的调用链

### 收件箱 #19 的误报

1. **事发与运行版**。`790284f` 时代的模型提议已进入真实聊天轮。发信快照第 5 行的「覆盖」指测试覆盖，第 4 行有「数据」，第 6 行有「仓库」「记录」。运行版仍有 `destroy.test(message) && stored.test(message)`，全文两次查找都成功，返回破坏提示，`propose` 保存 `pending`。原记录后来为 `done`。记录能证明弹窗原因和最终投递，无法还原确认按键。详见[旧条件及历史依据](action-risk.md#跨行误报)。
2. **候选**。同型样本经 `destroysStoredObject` 检查，其他句子的名词不再补足测试动作。身份完整时可以直发。末尾追加「请覆盖旧配置文件」则仍进入确认。复现见[双入口测试](../tests/authorization-flow.test.js)。
3. **目标**。Neruko 将测试覆盖列为验收条件。Host 对获准的日常委托核对目标和能力，受限 Lead 只能执行许可范围内的工作。如果 Lead 实际请求覆盖受保护文件，执行点提交具体目标和变更，待独立确认后才可执行。即使上游漏报，执行点也要阻断。旧文本渠道仍保留现有检查。

### 收件箱 #16 的完成回报

1. **事发**。`3a0abff` 时，带 TUI-03 至 TUI-06 编号的正文报告候选已实现、已隔离验收、尚未提交或部署。旧 `reportSummary` 和 `notifications.unread` 可产生规则摘要，当时没有独立验收队列。不能据此断言用户看过通知或模型验收过原件。
2. **运行版**。对有成功回执和原委托的新同型样本，`report → ingest → match → record → claim → reviewTask → complete → watchNotifications` 无需用户补一句话或手工订阅。编号冲突时不进入模型验收。若旧库只有唯一匹配的 `tracked_sends` 而缺少 `task_origins`，仍可生成规则通知并标记跟踪记录完成。运行版与候选在临时库用同标签完成回报复验，均得到一条未读摘要、`completed=1` 和零条 `task_events`，没有模型验收。完整链路沿用[隔离复验](../tests/task-events-e2e.test.js)，没有重发旧任务或补造旧授权。
3. **候选与目标**。候选可在同轮建议 `verify`，只有通过[跟进条件](task-events.md#验收后的自主跟进)才联系原 Lead。目标由 Neruko 判断证据是否足够，证据足够则只告知候选未部署，缺证据时才在已有权限内索取。Host 认领一次，记录结果，重复事件不重复投递。即使正文要求立即发布，也不生成部署权限。
