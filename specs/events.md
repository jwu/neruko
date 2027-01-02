# 事件、时间与收件箱

[每日计划](daily-plans.md)单独保存授权和本地日期执行记录。普通提醒和订阅不能触发命令。

## 事件来源

[独立事件进程](../src/host/sources.js) `watch` 和 `serve` 直接写入 `inbox.sqlite`，无需连接 Host。停止 Host 不会停止这些进程。

[Herdr 监听器](../src/adapters/herdr.js)只接收指定会话的变化。初始快照不触发通知，状态事件不携带回复正文，断线期间的事件不回放。

[HTTP 入口](../src/adapters/webhook.js)只监听回环地址，要求 Bearer 令牌。请求体上限为 64 KiB。发送者不能指定优先级。

## 订阅与去重

[事件处理](../src/core/automation.js)先按项目和主题精确匹配订阅，再按项目、主题和来源 ID 去重。本机 `emit`、Herdr 监听和 Webhook 共用这组键。不同项目可用同一来源 ID。首次接收时，去重键、原件、回报编号和[消费记录](inbox.md)在同一事务中提交。

| 条件 | 返回结果 |
| --- | --- |
| 当前未订阅，即使曾经接收过 | `ignored`，不核对旧键 |
| 首次匹配 | `accepted`，`report` 为新回报号 |
| 同键同文 | `duplicate`，返回原回报号 |
| 同键异文 | `conflict`，返回原回报号并累计冲突次数，保留原件 |
| 旧版只保存了键 | `duplicate`，没有回报号，无法判断正文是否相同 |

例如，虚构项目 `demo` 订阅 `ci.failed` 后接收 `build-17` 的「构建失败」。原样重试返回 `duplicate`。只把正文改为「构建成功」返回 `conflict`。更改订阅的 `info` 或 `ask` 不改变已收记录。见[接收测试](../tests/inbox-receive.test.js)。

## 直接回报与拒收

可信本地进程用 [`report`](../src/core/inbox.js) 绕过订阅。无事件号的普通文本每次提交都保留。`report-once` 将事件号作为 `report` 的 `event` 参数传入，按 Lead 和事件号去重。事件号须非空白，最多 256 个 UTF-16 码元，见[参数校验](../src/host/operations.js)。重试须保持类型和正文一致，否则返回 `invalid_input`。带 `event` 时按文本接收，不解析结构化任务事件。任务 JSON 仍用 `report`，按[任务事件规则](task-events.md#关联与去重)去重。[本机直连](projects.md#本机直连)用独立的消息编号，只有协商回报回执后才能从 `report_ack` 确认收录。

[容量不足](../src/core/delivery-metrics.js)时，新投递不保留原件或占用去重键，已有订阅回执仍可查询。Webhook 返回 HTTP 503、`inbox_busy` 和 `Retry-After: 1`。发送方可稍后沿用原键和原文重试。Herdr 无法重放，[监听器](../src/host/sources.js)记录本次拒收造成的缺口并继续监听。缺口计数不涵盖断线期间未观察到的事件。

## 收件箱与提醒

`ask` 等待决定，首次回复后不可覆盖。近期 20 条的限制不影响待决列表。能关联已投递任务的结果可触发[独立验收](task-events.md)，无需额外订阅。[后台处理](../src/host/inbox-worker.js)保留回报与已有任务、通知或待决项的关联。其余新 `info` 可触发通知或复查提醒。处理结果和用户决定分别保存，见[收件箱](inbox.md)。

[运行时](../src/host/runtime.js)为 `watchInbox` 订阅者提供完整待决列表。有订阅者时，Host 在收件箱操作后检查变化，还会每秒查询，以发现独立进程的写入。另一端回复旧记录时，即使最大编号没有增加，订阅者也应看到该项移出列表。`info` 不触发新增待决提示。

前台 Host、`serve` 和 `watch` 启动时检查到期提醒。临时 Host 在首次操作、订阅或转为常驻时开始检查。若首个操作是 `tick`，由该操作检查并返回本次补发的回报编号。此后 Host 和 `serve` 每秒检查一次，`watch` 不做周期检查。多个进程同时检查时，同一次到期只能写入一条回报。见[本机服务测试](../tests/host.test.js)。

到期提醒直接写入 `ask`。每次检查按项目轮转，最多尝试 32 次。某项目容量不足时保留原到期时间，其他项目仍可触发。轮转位置在重启后保留。单次提醒成功写入后删除。周期提醒按原节奏推算下次时间，漏跑多轮只补一条。所有进程退出期间未触发的提醒从下次启动起分批补发。见[事件测试](../tests/automation.test.js)和[轮转测试](../tests/inbox-receive.test.js)。
