# 对话与记忆

## 共享会话

[Host](../src/host/server.js) 在 `writer.sqlite` 上持有独占写入权。同一数据目录可连接多个客户端，只有一个 Host 能写对话。[收件箱](events.md#收件箱与提醒)使用独立数据库。

[运行时](../src/host/runtime.js)按需打开对话。前台 `host` 启动或临时 Host 转为常驻时，若已有 `chat.sqlite`，还会主动打开对话。[agent.js](../src/agent.js) 每次打开时读取模型配置和[人格](../NERUKO.md)，配置同一根会话并调用 `harness.resume`。重开后模型请求仍应包含先前对话。客户端重新连接已打开的会话不会重载配置。

运行时的模型指令来自 `NERUKO.md`。研发入口 `AGENTS.md`、`specs/writing/` 和研发角色指令不拼入模型请求。调整研发规范时保留现有人格，调整终端提示时由客户端负责显示。

模型只通过 `lookup` 查询登记、订阅、提醒、待决和近期回报。外来文本中的命令保持为数据。普通聊天、简报和回报不能执行 `/send` 或 `/start`。`brief` 的快照只含全部待决项。没有待决项时返回 `{ empty: true }`，不提交模型请求。`status` 还包含最近 20 条回报。见[对话回归](../tests/neruko.test.js)。

## 提交与观察

[对话适配器](../src/conversation.js) 将 `requestId` 传给 Durable，返回 `submissionId`。相同请求编号重试同一次提交应得到同一回执。忙时采用 [followUp](https://github.com/earendil-works/pi/blob/v1.12.0/packages/durable/README.md#busy-conversations)，当前回答结束后再处理后续输入。

上一轮模型回答失败且当前没有运行中的任务时，若 `wait(submissionId)` 等待的请求仍在队列中，等待以 `queued_after_failure` 报错，提示中包含提交编号。原请求保留在队列中，仍计入 `queued`。提交新输入可继续处理。停止订阅或断开等待不会清空队列。`abortConversation` 对应终端的 `/abort`，会中止共享会话的当前输入和排队输入。

`watchConversation` 用 [Durable Watch](https://github.com/earendil-works/pi/blob/v1.12.0/packages/durable/README.md#watching-a-conversation) 返回初始视图和后续完整视图。同一提交上，新订阅和持续订阅的历史窗口一致。见[对话订阅测试](../tests/conversation.test.js)。

| 字段 | 当前含义 |
| --- | --- |
| `entries` | 先取最近 100 条 Durable 原始记录，再筛选可见消息。每项含稳定编号 `id`、角色 `role` 和正文 `text`。简报和状态请求只显示 `/brief` 和 `/status`。助手消息仅保留结束原因是 `stop` 或 `length` 的非空文本 |
| `running` | 当前是否有运行中的任务 |
| `failed` | `pi.live.runFailure` 是否有值。只返回布尔值，不包含原始异常 |
| `partial` | 正在生成的文本，可能先于落盘显示，不能作为完成回执 |
| `queued` | Durable 输入队列 `pi.inbox` 中模式非 `write` 的条目数，与项目收件箱分开 |

目前没有历史翻页接口。按需补读旧记录的目标见[多端分层](layout.md#多端分层)。
