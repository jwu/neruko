# 对话与记忆

## 共享会话

[Host](../src/host/server.js) 在 `writer.sqlite` 上持有独占写入权。同一数据目录可连接多个客户端，只有一个 Host 能写对话。[收件箱](events.md#收件箱与提醒)使用独立数据库。

[运行时](../src/host/runtime.js)按需打开对话。前台 `host` 启动或临时 Host 转为常驻时，若已有 `chat.sqlite`，还会主动打开对话。[agent.js](../src/agent.js) 每次打开时读取模型配置和[人格](../NERUKO.md)，配置同一根会话并调用 `harness.resume`。重开后模型请求仍应包含先前对话。客户端重新连接已打开的会话不会重载配置。

运行时的模型指令来自 `NERUKO.md`。研发入口 `AGENTS.md`、`specs/writing/` 和研发角色指令不拼入模型请求。调整研发规范时保留现有人格，调整终端提示时由客户端负责显示。

模型通过 `lookup` 查询登记、[每日计划](daily-plans.md)、[一次性运行](daily-plans.md#一次性执行)、在线 Agent、订阅、提醒、待决、近期回报和操作记录。`runs` 展示最近 20 条运行。分别说明是否调用、文件是否变化、日志是否仍为默认开场白。旧 `existing` 可重新提议，未知状态须先核对。`actions` 视图可按 `taskId` 核对任务历史和投递回执。用户要求查找或联系 Agent 时，`agents` 视图可列出最多 20 个候选或核对单个地址，只返回地址、机器、目录、状态和自报项目名。预览禁用在线查询。前台聊天还可通过 [lead 视图](lead-read.md)静默核对本机绑定，按需读取未被项目拒读列表关闭的匹配工作历史。调查轮与行动轮互斥。

[对话适配器](../src/conversation.js)以当前运行轮已接收的 `chat` 输入标识真实聊天轮。排队中的其他任务、模型参数和外来文本不能充当本轮委托。[模型工具](../src/agent.js)将 `propose` 和 `stopTask` 交给 Host 按[授权条件](authorization.md#单次操作确认)处理，发信中断后不重放。聊天正文里的 `/send` 和 `/start` 只作文本。

简报和状态请求不授权发信。`brief` 的快照只含全部待决项。没有待决项时返回 `{ empty: true }`，不提交模型请求。`status` 还包含最近 20 条回报。见[对话回归](../tests/neruko.test.js)。

## 提交与观察

[对话适配器](../src/conversation.js) 将 `requestId` 传给 Durable，返回 `submissionId`。相同请求编号重试同一次提交应得到同一回执。忙时采用 [followUp](https://github.com/earendil-works/pi/blob/v1.12.0/packages/durable/README.md#busy-conversations)，当前回答结束后再处理后续输入。

上一轮模型回答失败且当前没有运行中的任务时，若 `wait(submissionId)` 等待的请求仍在队列中，等待以 `queued_after_failure` 报错，提示中包含提交编号。原请求保留在队列中，仍计入 `queued`。提交新输入可继续处理。停止订阅或断开等待不会清空队列。`abortConversation` 对应终端的 `/abort`，会中止共享会话的当前输入和排队输入。

`watchConversation` 用 [Durable Watch](https://github.com/earendil-works/pi/blob/v1.12.0/packages/durable/README.md#watching-a-conversation) 返回初始视图和后续完整视图。同一提交上，新订阅和持续订阅的历史窗口一致。见[对话订阅测试](../tests/conversation.test.js)。

| 字段 | 当前含义 |
| --- | --- |
| `entries` | 先取最近 100 条 Durable 原始记录，再筛选可见消息。每项含稳定编号 `id`、角色 `role` 和正文 `text`。简报和状态请求只显示 `/brief` 和 `/status`。助手消息仅保留结束原因是 `stop` 或 `length` 的非空文本 |
| `before` | 更早历史的游标。值为不透明字符串或 `null`，用法见[历史分页](#历史分页) |
| `running` | 当前是否有运行中的任务 |
| `failed` | `pi.live.runFailure` 是否有值。只返回布尔值，不包含原始异常 |
| `partial` | 正在生成的文本，可能先于落盘显示，不能作为完成回执 |
| `queued` | Durable 输入队列 `pi.inbox` 中模式非 `write` 的条目数，与项目收件箱分开 |

## 历史分页

[本机客户端](../src/client.ts)用 `client.history({ before, limit })` 读取比当前窗口或上一页更早的记录。首次请求原样传入订阅快照的 `before`，之后传入上一页返回的 `before`。客户端不解析游标，也不用消息 `id` 推算游标。`limit` 是每页可见消息的上限，默认为 50，取值为 1–100 的整数。缺少游标、传入空字符串、`null` 或无效游标，以及 `limit` 越界或类型错误时，Host 返回 `invalid_input`。

返回值为 `{ entries, before }`。`entries` 按从旧到新的顺序排列，字段与可见性规则同[订阅快照](#提交与观察)。每次最多扫描 100 条原始记录。内部记录占用扫描额度，不计入可见消息数。因此，即使还有更早的消息，一页也可能不足 `limit` 条，甚至为空。

例如，某页只含工具记录，返回的 `entries` 为空。若 `before` 是字符串，客户端仍可继续读取更早的消息。若 `before` 为 `null`，客户端停止翻页。
