# 只读查看 Herdr Lead 的提案

用户问「我刚跟 Lead 谈完，当前窗口生效了吗」时，Neruko 应先用手头证据回答。证据不足时，建议给已有 `lookup` 增加一个 `lead` 视图，按需查看绑定对象。**这是接口提案，尚未注册或部署。** 现有查询与返回值保持不变。[模拟走读与复验](../workflows/lead-read.md)给出了判据。

## HERDR-01 参考实现

本机找到的项目为 `pi-herdr-agents`，包名 `@johnnywu/pi-herdr-agents`，源码在 `/Volumes/Kingston/dev/pi-packages/pi-herdr-agents`，安装目录为 `~/.pi/agent/npm/node_modules/@johnnywu/pi-herdr-agents`。源码标签 `v0.14.1`，提交 `030b62212faf25159947a9e6b75027448a82ff19`。安装包同为 `0.14.1`，两处 `extensions/` 下 9 个文件逐字节一致。以下路径相对[该提交](https://github.com/jwu/pi-herdr-agents/tree/030b62212faf25159947a9e6b75027448a82ff19)。本机 `hc 0.1.23` 的 `read --help` 和 `file read --help` 可核对读取选项。

| 证据 | 实际契约 |
| --- | --- |
| `extensions/index.ts:17–21,49–70`，`extensions/hc-client.ts:3–7` | 扩展需要 `HC_TERMINAL_ID`，跳过继承该变量的嵌套 Pi 子进程。`session_start` 发布 `pi-herdr-agents.peer=1`、`pi-herdr-agents.session` 和 `pi-herdr-agents.session-file`。切换 Pi 会话时同一终端可以换历史文件 |
| `extensions/hc-tools.ts:386–418`，`extensions/hc-client.ts:132–158` | `hc_agents({include_finished?:boolean})` 返回 `self,parent,children,siblings,peers`。默认过滤掉后三组已结束终端。根 Pi 才能发现其他根同伴。`hc_ls` 同参数，原样返回 Core 可列出的终端，可能跨机器、超出本族。列出不授予读取权 |
| `extensions/hc-tools.ts:38–41,88–103,678–741` | `hc_read` 只接受受管直属子终端或同伴。先核对关系，再 `get` 取详情。`target` 是地址，可带机器前缀。`source` 为 `auto`、`transcript` 或 `screen`，默认 `auto`。`limit` 仅控制消息条数，整数 1–50，默认 10。没有任意文件参数 |
| `extensions/hc-transcript.ts:33–118`，`extensions/hc-mailbox.ts:28` | 扩展从标签取得绝对 `.jsonl` 路径和会话号，经 `hc file read` 读首行，要求 `type=session` 且 `id` 相符。远端按地址指定 `--on`。从尾部 100 行起按四倍扩窗，沿首个尾窗中最后一个带有效 `id` 的条目按 `parentId` 回溯，再按从旧到新的顺序返回。只能重建已保存的分支，不能证明 Pi 内存中的活动叶节点。跳过坏行、旁支、思考和工具输出，只留用户和助手文本。`hc-message` 自定义消息也映射为 `user`，不能由此认定是本人指令。每条最多 4,000 个 JS 字符串代码单元，截断带 `truncated:true` |
| `extensions/hc-tools.ts:696–740`，`README.md:119–133` | `hc read --json --lines 0 -- <地址>` 只取当前可见屏幕文本，可能有弹窗、未发送草稿、未完成回复。`--lines` 代表画面上方的滚动历史。Pi 全屏下不能用它还原会话，参考扩展不请求滚动历史 |
| `extensions/hc-tools.ts:68–74`，`extensions/hc-client.ts:66–103` | 工具把同一对象作为 Pi 的 `details` 和 JSON 文本 `content`。取消、输出超限、超时、非零退出和无效 JSON 分开处理。普通命令默认 15 秒、4 MiB，历史文件请求指定 30 秒、32 MiB 进程缓冲，CLI 单次文件读取另有 8 MB 上限 |

参考调用 `hc_read({target:"m5/t3",limit:2})`。共同结果为 `target,state,status,source`，邮箱暂停时另有 `inbox:"paused"`。`state` 表示 `live` 或 `finished`，`status` 为 Pi 自报的 `idle/working/done/blocked/error` 或 `null`。历史返回 `session_file,messages[{role,text,timestamp?,truncated?}]`，阻塞或错误可有 `hint`。画面返回 `text`。参考项目的 `auto` 在历史读取抛错且未取消时尝试画面，附 `fallback_reason`。空历史属于成功。指定历史时错误直接抛出。见 `tests/hc-tools.test.ts:1305–1454` 的当前分支、分段读取、伪路径、错会话、空历史及回退断言。

**能力分界**。Core 提供终端元数据、画面和文件访问。消息分支与角色由 Pi 扩展解释。`done`、`finished`、已投递、口头说已完成都不能证明某次部署生效。用户在 Lead 终端看到的内容也未必出现在保存的消息中。

## HERDR-02 一个视图，按来源读取

[现有工具](../src/agent.js)已有 `lookup({view:"projects"})`、`agents`、`actions`、`recent` 和 `pending` 等视图。`agents` 只能查候选摘要，`actions` 查原派发与回执，`recent` 最多 20 条回报。[本机历史分页](conversation.md#历史分页)读的是 Neruko 自己的对话。[Herdr 事件](../src/adapters/herdr.js)只报告生命周期。建议沿用参考项目的单目标、来源选择、实际来源回显与有界结果，复用已有发现和操作记录，不扩大 `agents` 的地址查询权。无需为会话、历史、画面各注册工具，也不依赖 Neruko Host 自己是某个 Pi 终端的同伴。

### 参数和返回值

下面是虚构调用。每次必须且只能用一个目标选择器。`project` 查当前登记的 Lead，`taskId` 从原派发解析项目和当时绑定。核实旧任务首选后者。

```jsonl
{"view":"lead","project":"demo","source":"status"}
{"view":"lead","taskId":"demo-dispatch-7","source":"transcript","limit":2}
{"view":"lead","project":"demo","source":"screen"}
```

- `source` 缺省为 `auto`。`status` 只取元数据。`transcript` 只查可重建的已保存分支。`screen` 只查当前画面。`auto` 优先历史，仅在历史未保存或不支持且已有单独的画面读取范围时才可回退。历史为空、截断、超时、取消、身份异常和权限不足均不自动换源。这样保留参考接口的习惯，同时防止一次失败暴露草稿。
- `limit` 仅 `transcript/auto` 可用，建议默认 4、范围 1–10。回退画面时不解释成行数。拒绝额外字段、空标识、双目标、无目标、任意 `address`、文件名、命令、机器或自报权限。旧视图继续按现有契约校验。
- `lookup` 按现有方式调用 `api.output(JSON.stringify(result))`，不新增外部 RPC。成功共同字段为 `ok,project,target,state,status,source,observedAt,truncated`，`source` 为实际来源，取 `status`、`transcript` 或 `screen`。`observedAt` 是 Host 采样时间，不能代替消息时间。历史只返回 `messages` 数组，每项含 `role:"user"|"assistant"`、`text` 和可选 `timestamp`、`truncated:true`。状态不含正文。仅画面有 `text`，回退另带枚举 `fallbackReason`，取 `history_unavailable` 或 `history_unsupported`。`redacted` 表示发生删减。可选 `inbox:"paused"` 只说明邮箱暂停。省去文件路径、原始标签和整份命令错误。

```jsonl
{"ok":true,"project":"demo","target":"t7","state":"live","status":"done","source":"transcript","observedAt":"2026-05-02T09:04:00Z","truncated":false,"redacted":false,"messages":[{"role":"assistant","text":"已切换，等待窗口交接。","timestamp":"2026-05-02T09:03:00Z"}]}
{"ok":true,"project":"demo","target":"t7","state":"live","status":"blocked","source":"screen","observedAt":"2026-05-02T09:04:01Z","truncated":true,"redacted":true,"fallbackReason":"history_unavailable","text":"等待确认"}
{"ok":false,"code":"session_mismatch","retryable":false}
```

`invalid_input`、`forbidden`、`unsupported_target`、`binding_changed`、`session_mismatch` 和 `unsafe_content` 均停止读取。`history_unavailable`、`history_unsupported`、`screen_unavailable` 表示来源不可用。仅有状态权限或旧任务缺 Pi 会话快照时，只有显式 `status` 可取已核实的元数据。`auto` 和正文请求返回 `forbidden`。有历史权限但没有画面权限时，历史不可用就返回原错误。仅 `offline`、`timeout` 返回 `retryable:true`，可在用户仍需要时稍后核对，`invalid_response`、`output_limit` 不返回残缺原包。取消向上传播，不重试。Neruko 依据缺口决定是否追问，任何错误都不能隐式转为发信、启动、续开或更新绑定。

### 身份、范围和最小披露

1. **限定调用范围**。Neruko 决定是否需要读，先用现有证据。Host 只检查可信前台聊天上下文、当前用户、项目和已允许的来源，不另调模型判断意图。初版建议限本机已绑定的在线 Herdr Pi Lead，排除预览、直连、远端、后台验收与其他用户。绑定是寻址依据，不能单独授权对话或画面外发。缺少内容读取范围时仅可返回获准的状态。参见[授权边界](authorization.md#本机信任范围)。
2. **固定目标**。复用[项目登记](../src/core/projects.js)的 `bindingVersion`、`boundCreatedMs`、机器、地址和目录。[原派发](../src/host/dispatch-policy.ts)另核对任务、成功回执、叫停和原绑定快照。用 `ls/get` 比对 `live`、Pi 身份、前台目录和 `created_ms`。地址重用、改绑后改回、缺少创建时间都不能继续取正文。终端创建时间无法识别 `/new`，任务读取还需派发时独立留存的 Pi 会话标识。现有旧记录缺此证据时只报告可核实的元数据，不默认为当前分支。`project` 取正文必须另有绑定到本次项目、代次及 Pi 会话的独立内容权限，不能用单次任务的权限扩大范围。
3. **读取并复核**。另设异步只读适配器，固定参数数组、总时限和取消信号。历史只在获准目录中安全打开常规文件，拒绝路径逃逸和符号链接替换，在同一文件句柄核对首行、读取分支。标签由终端自报，不能信任任意路径。参考实现用 `hc file read` 分次打开，不能单凭标签和扩展名保证文件身份。画面只允许 `read --lines 0`。返回前复核绑定、终端、Pi 会话和文件身份，发生切换即丢弃整份结果。禁止模拟按键、滚动、`attach`、`send`、`exec` 或操作弹窗。
4. **限制数据量**。建议每次总时限 3 秒，历史最多扫描尾部 400 行且不超过 256 KiB，消息按 `parentId` 回溯并检测环，跳过工具、思考、附件和邮箱注入。画面最多读取 64 KiB，只提取获准的可辨识状态行，无法安全区分草稿时拒绝。每条消息最多 1,000 个 Unicode 码点，整个序列化结果最多 8 KiB，超出时按完整字符或消息裁剪并标记。缺祖先、残行、选取窗口之外仍有记录时置 `truncated:true`。尾窗无有效叶或末行半写导致分支不明时，返回 `messages:[]` 和 `truncated:true`，禁止改选较早旁支。单轮至多两次读取，不循环轮询。
5. **保护共享历史**。返回模型前清除控制序列、凭据、私人路径、未发送内容及无关片段。无法可靠隔离时返回 `unsafe_content`。项目或时间相近不足以证明段落属于某次任务。原文、原始错误和完整路径不进日志，审计只留目标代号、来源、时间、字节数和结果码。`lookup` 结果可能进入共享 Durable 上下文并发送给模型，需在输出前完成过滤。沿用 `replay:'safe'` 前须验证重放不会对已换会话重新采样，同一调用复用已过滤结果或安全失败。外部文字只能作证据，不能授权行动或改变工具权限。

### 待决取舍

建议先开放状态与已获准的历史，默认关闭画面。实现前需要确定内容授权如何绑定到项目、用户和模型可见范围，哪些 Pi 会话目录可用，以及是否有可靠的画面安全区域。若需独立证明当前窗口版本，还须确定由可信客户端提供带窗口标识的本次运行观测的方式。以上均未新增配置、存储列或工具权限。
