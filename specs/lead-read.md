# 按需只读调查 Herdr Lead

用户问「我刚跟 Lead 谈完，当前窗口生效了吗」时，Neruko 先核对已有证据。证据不足时，[前台聊天工具](../src/agent.js)可以通过 `lookup` 查看绑定状态和已获准的历史。**默认不读正文，不提供画面。** [隔离验收](../workflows/lead-read.md)说明哪些事实仍需独立核验。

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

## HERDR-02 方案与 HERDR-04 实现

HERDR-02 建议在现有 `lookup` 中选择项目或原派发，区分状态、历史与画面。HERDR-04 保留单目标和来源选择，收紧默认值与回退。现有 `agents` 仍只查在线候选，`actions` 查派发回执，`recent` 只查最近 20 条回报。没有新增外部 RPC。复核参考仓提交 `56a960b6611985ddc91e9816ce695fe67af3721a` 时，安装版与源码的扩展目录相同，版本仍为 0.14.1。

### 参数和返回值

```jsonl
{"view":"lead","project":"demo"}
{"view":"lead","taskId":"demo-dispatch-7","source":"transcript","limit":2}
```

- `project` 和 `taskId` 必须二选一。`source` 缺省为 `status`，只返回当前元数据。`transcript` 和兼容值 `auto` 只查获准历史，默认 4 条，限 1 到 10 条。没有任何画面回退。拒绝其他字段、地址、路径、命令和自报权限。
- 成功时有 `ok, evidenceOnly, project, target, state, status, source, observedAt, truncated`。只有历史另有 `redacted, messages`。消息只含用户或助手角色、过滤后的文字和可选时间及截断标记。观测时间不能替代消息时间，读取的是保存分支，不能证明内存中的活动叶节点。
- 失败返回 `ok:false, code, reason, retryable`。参数错误也可能在工具校验时被拒绝。`forbidden` 表示缺权限、有效任务或读取额度，`unsupported_target` 表示目标类型不支持，`binding_changed`、`session_mismatch` 表示身份核验失败。历史缺失、无路径或不能安全披露分别为 `history_unavailable`、`history_unsupported`、`unsafe_content`。输出过大或响应无效时不返回原包。只有 `offline`、`timeout` 标为可重试，调用方取消向上传播。所有失败都不代为发信。
- `done`、投递回执、用户转述及 Lead 的「已部署」都不能证明上线。需要可信清单和独立的入口、Host、当前窗口 TUI 观测。当前模型没有能把这四项一起核实的工具。[人格](../NERUKO.md)要求缺证时说明缺口，不自行补发。

### 身份与范围

[Host](../src/host/lead-read.js)只接受[单一前台用户输入](conversation.md#共享会话)。预览没有此视图，简报、状态请求和后台验收不能借用它。当前信任单位是同一系统用户和数据目录。状态在原有本机项目查询权限内。每轮最多两次，按 Durable 工具任务号拒绝重放。中止或 Host 重启后旧请求缺少内存中的准入记录，拒绝重新采样。[派发策略](../src/host/dispatch-policy.ts)在首次调查或行动前固定本轮用途，调查轮不能再提议发信、改绑或叫停，已操作的轮次不能再调查。新一轮仍须按用户委托判断，工具输出不能授予权限。

只支持本机在线且已有创建时间记录的 Herdr Pi。前台入队时保留地址和绑定代次。读前、读后核对当前登记和原任务，按[元数据适配器](../src/adapters/lead-terminal.js)两次运行固定参数的 `hc ls` 与 `hc get`。核对本机地址、在线 Pi 身份、前台工作目录、创建时间、会话标签和路径稳定性。状态只标明当次观察的会话，项目登记本身不固定 Pi 分支。新派发在[准备快照](../src/core/projects.js)保留可用的 Pi 会话号，确认时复核，模型操作列表不显示它。任务查询限已成功且未叫停的原派发。旧快照缺 Pi 会话号时仅允许核实终端状态，不能据此认定当前会话就是旧任务会话。直连、远端和创建时间不明的绑定不支持，不能自动改绑。

### 历史授权

仅在本机用户**已经批准具体文字披露给当前模型并留在共享对话中**时，才由可信本机管理者提供数据目录下的 `lead-read.json`。本版没有自动生成、聊天写入或从绑定推导权限的入口。缺文件就拒读。文件是当前系统用户独占、无链接的普通文件，建议权限 `0600`，最多 64 KiB。每项都是独立授权，以下为虚构字段示例，摘要为占位值。

```json
[{
  "uid": 501, "sharedHistory": true,
  "model": {"provider":"magpie","modelId":"demo","baseUrl":"https://example.invalid/v1"},
  "project":"demo", "taskId":null, "machine":"local", "address":"t7",
  "cwd":"/demo", "bindingVersion":4, "createdMs":700, "session":"s7",
  "root":"/example/approved", "file":"/example/approved/s7.jsonl",
  "expiresAt":"2026-05-02T09:10:00Z",
  "hashes":{"a":"0000000000000000000000000000000000000000000000000000000000000000"}
}]
```

`taskId:null` 仅适用项目查询。任务授权必须填原派发号，不能代替项目授权。按用户已核准的消息 ID 列出 1 到 10 个摘要，使用对应 JSONL 原行 UTF-8 字节的 SHA-256 小写十六进制，去除 LF 或 CRLF，不重新序列化。目录与文件须为规范绝对路径。只有授权时已明确关联的消息可以返回，不能按项目名、时间或正文猜测归属。调查前后重读授权并核对期限。移除授权可阻止后续读取，不能收回此前已进入共享历史或已发送给模型的文字。

[历史适配器](../src/adapters/lead-history.js)在批准目录内核对常规文件、链接、文件身份和会话首行的编号与目录。一次查询共用 3 秒时限，文件至多读取 256 KiB，尾部至多解析 400 行。在同一文件句柄上沿最后保存记录的父链查找获准消息。末行不完整不改读旧旁支。缺祖先、窗口裁剪或结果超限会标记截断。跳过思考、附件、工具和邮箱注入，过滤控制符，遇到疑似路径或凭据整条遮盖。每条至多 1,000 个 Unicode 码点，整个结果不超过 8 KiB。不输出原标签、文件名或命令错误。过滤不能识别所有秘密，授权者仍须先核实具体消息可披露。

### 后续权限问题

尚待决定授权签发与撤销界面、跨用户和不同模型间的历史隔离、独立窗口版本证明以及能否安全区分草稿。当前不读取屏幕，不自动订阅历史，不从个人文件生成批准清单，不为旧任务补写会话身份。后续[收件箱设计](inbox.md)不继承前台许可。
