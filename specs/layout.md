# 代码布局

## 当前实现

| 位置 | 负责什么 |
| --- | --- |
| [neruko.js](../neruko.js) | 兼容原来的 Node 启动命令，只加载 CLI |
| [src/cli.js](../src/cli.js) | 选择启动方式，连接或启动 Host，分派独立事件进程 |
| [src/terminal-input.js](../src/terminal-input.js)、[src/terminal-scroll.js](../src/terminal-scroll.js) | 前者分离鼠标报告和导航按键，后者跟踪消息位置、滚动条和自动跟随状态 |
| [src/terminal-selection.ts](../src/terminal-selection.ts)、[src/terminal-clipboard.ts](../src/terminal-clipboard.ts) | 按可见正文和草稿的字素范围绘制选区，显式复制时使用系统剪贴板工具或 OSC 52 |
| [src/terminal-avatar.js](../src/terminal-avatar.js) | 将[趴姿原画](../assets/neruko-perch.json)绘制为透明像素动画，图片协议不可用时用四行前景字符代替 |
| [src/terminal-highlight.js](../src/terminal-highlight.js) | 识别全屏回答中的 Markdown 和代码，生成显示文本和样式范围，保留对话原文 |
| [src/terminal-table.js](../src/terminal-table.js) | 按终端显示宽度对齐表格、折行，关闭高亮时仍排版表格。见[表格测试](../tests/terminal-table.test.js) |
| [src/terminal-settings.js](../src/terminal-settings.js)、[src/terminal-colors.js](../src/terminal-colors.js) | 前者读取[终端偏好](../GUIDE.md#终端偏好)并合并局部覆盖，后者定义主题与终端前景色、背景色降级规则 |
| [src/terminal-session.js](../src/terminal-session.js) | 让交互式聊天在重连期间保留输入和订阅，按连接区分新旧快照 |
| [src/terminal.js](../src/terminal.js) | 解析终端命令，用 `readline` 读取输入，选择全屏或逐行显示 |
| [src/terminal-screen.js](../src/terminal-screen.js) | 在备用屏幕上排列消息、显示草稿和定位光标，负责翻阅消息与退出清理 |
| [src/timeline.js](../src/timeline.js) | 按消息 `id` 合并订阅和历史页，供客户端补读可见消息 |
| [src/protocol.ts](../src/protocol.ts)、[src/client.ts](../src/client.ts) | 协议定义请求参数、回执和订阅视图。客户端按帧编号分发结果，只导入类型 |
| [src/local.js](../src/local.js) | 通过本机 Unix 域套接字传输逐行 JSON |
| [src/reconnect.js](../src/reconnect.js) | 协调重连、取消等待和两份订阅快照的交付 |
| [src/host/](../src/host/) | 管理连接、写锁、操作校验、项目工作线程、收件箱刷新和提醒 |
| [src/agent.js](../src/agent.js)、[src/conversation.js](../src/conversation.js) | 前者配置模型、人格和工具，后者提交对话、等待回答并筛选可见记录 |
| [src/core/](../src/core/) | 项目路由、收件箱、SQLite 事务、事件分流和定时规则 |
| [extensions/](../extensions/) | 用户按需加载的 Pi 扩展，通过本机连接接收消息和回报结果 |
| [src/adapters/](../src/adapters/) | 执行 Herdr 命令、读取事件流和接收 HTTP 请求 |
| [tests/](../tests/) | Node 测试、模拟服务和隔离数据 |
| [scripts/](../scripts/) | 仓库维护脚本，包括[按需预览](../workflows/change.md#按需预览)和[独立安装的更新与回退](../workflows/deploy.md)。正式聊天的启动不依赖这些脚本 |

新增模块优先使用 TypeScript。Node.js 24 直接运行 `.ts`，相对导入写明文件扩展名，纯类型用 `import type`。保留已有 JavaScript 入口，按模块逐步迁移。运行 `npm run typecheck` 检查类型，`npm test` 会先检查类型再运行测试。配置见 [tsconfig.json](../tsconfig.json)。

从入口向核心传入外部能力。比如[项目工作线程](../src/host/project-worker.js)将 [hc](../src/adapters/herdr.js) 传给[项目路由](../src/core/projects.js)，项目路由决定何时发信，测试可直接替换命令执行器。核心模块不导入 CLI，也不直接启动外部进程。

[路径定义](../src/paths.js)从模块位置确定仓根，默认数据仍在仓根的 `.data/`，人格仍在 `NERUKO.md`，`/self` 默认登记仓根，独立安装时可[指定研发仓](projects.md#本仓登记)。`NERUKO_HOME` 只覆盖数据目录。从其他目录调用根入口时，上述位置保持不变。检查方法见[验证流程](../workflows/verify.md)。

## 配置与扩展

新增功能遵循[产品核心原则](../ROADMAP.md#核心原则)。评审时核对以下行为。

- **默认可用**。明确区分运行所需的凭据、连接信息和可选偏好。省略偏好时使用默认行为。缺少必要授权时说明原因，配置不能代替授权。
- **允许局部覆盖**。用户只需写下希望改变的值。未指定的项沿用所选预设或内置默认值，删除覆盖后恢复继承。多处可设置同一项时，说明优先级和生效范围。
- **保留扩展空间**。按职责隔离可替换的部分。新增同类选项时，旧配置仍有效，调用方无需按每个选项分别处理。先用具体需求验证扩展方式，再决定是否需要公开接口。

以终端主题设计为例，客户端负责把界面用途映射到颜色。只改开屏标志的前景色时，正文和提示符沿用原有颜色，终端背景保持不变。删除该设置后，标志恢复所选预设或内置默认的颜色。新增配色无需修改 Host、对话记录或项目权限。主题按终端色深选择前景色和用户气泡背景色，无色模式优先于单项覆盖，见[终端测试](../tests/terminal.test.js)。

## 多端分层

当前终端通过本机客户端连接独立宿主（Host）。交互终端订阅对话和待决列表，管道输入和一次性问答等待回答。独立的[事件入口](events.md#事件来源)直接写收件箱。下图表示多端目标，独立 TUI、App、WebUI 和远程接入尚未实现。

```text
CLI / TUI / App / WebUI
       ↓ 提交操作       ↑ 观察状态
       客户端 SDK 与共享协议
       ↓                ↑
       Neruko Host
       ├── 对话运行时 → Pi Durable
       └── 项目、收件箱、事件、提醒 → core
```

| 边界 | 多端目标职责 |
| --- | --- |
| 客户端 | 把命令、按键和表单转换为操作，维护草稿、焦点、滚动位置与渲染状态 |
| 协议与 SDK | 定义操作、回执、可见状态和错误码，管理订阅与重连。各语言可分别实现 SDK，客户端无需加载 Node、数据库或 Harness |
| Host | 验证身份与权限，校验输入，协调用例，筛选对外可见的状态，管理后台工作。客户端不直接打开数据库或调用 Herdr |
| Pi Durable | 维护对话记录、运行进度、输入队列和任务恢复。Host 从会话视图生成客户端状态 |
| core | 维护[项目绑定](projects.md)、[首次回复、去重和提醒](events.md)等规则及事务。现有 SQLite 实现可保留 |

Host 负责组装依赖、打开和释放资源，通过 [agent](../src/agent.js) 接入 Durable。[通信渠道](../src/host/agent-routes.js)按项目绑定选择直连或 Herdr，项目模块决定能否启动或发信，Herdr 适配器负责平台差异、命令参数与执行。当前 [projects.js](../src/core/projects.js) 仍拼装启动参数，客户端不能依赖这套参数。

### 同一个操作在各端的含义

[本机客户端](../src/client.ts)直接提供提交、等待、订阅、历史分页和中止方法。其余操作通过 `call(method, params)` 调用[运行时](../src/host/runtime.js)和[操作表](../src/host/operations.js)。下表按操作名列出语义。操作回执说明请求是否受理，订阅更新反映工作进展。各端按结果类型和错误码分支，不解析终端文案。Host 只返回获准展示的字段，排除内部提示、工具原始输出、模型配置和原始异常。

| 操作示例 | 共享语义 |
| --- | --- |
| `submit({ requestId, text })` | 受理后返回 `submissionId`。同一会话的请求编号跨客户端唯一。仅重试同一次提交时沿用原 `requestId`，各端不能各自从 1 编号。正文中的 `/send` 只作文本。一次性 CLI 的 `ask` 可以等待最终结果 |
| `wait(submissionId)` | 按提交编号等待回答，成功时返回 `{ text }`。断开连接只取消该客户端的等待 |
| `watchConversation()` | 先返回当前可见的历史窗口、运行进度和排队状态，再持续更新。中途接入也能看到当前回答 |
| `history({ before, limit })` | 按[历史分页](conversation.md#历史分页)读取更早的可见消息，返回 `{ entries, before }`。读取不改变订阅窗口 |
| `watchActions()`、`decideAction(id, approve)` | 独立订阅[操作记录](authorization.md#单次操作确认)，返回全部未结请求和最近 20 条已结请求。只有待确认项可提交决定，只接受编号和布尔值，结果未知时不重试 |
| `watchInbox()` | 返回[完整待决列表](events.md#收件箱与提醒)及后续变化 |
| 订阅句柄的 `stop()`、客户端的 `abortConversation()` | 前者只解除当前订阅。后者中止共享会话，多端接入时须单独授权。CLI 的 `stop` 调用 `shutdown`，请求停止整个 Host |
| `brief`、`status` | Host 构造[对话快照](conversation.md#共享会话)。有提交时返回 `submissionId`，空简报返回 `{ empty: true }` |
| `pending()`、`recent()` | 返回回报列表，包含编号、来源、类别、正文、创建时间和可空的回复。待决按编号升序，近期按编号降序取 20 条 |
| `reply({ id, body })` | 空白回复返回 `invalid_input`。原子更新成功返回已保存的编号。目标已不再待决或不存在时返回 `not_pending`，客户端刷新列表 |
| `start({ project })`、`send({ project, text })` | 两项分开调用，多端接入时须分别授权。由 core 复查绑定，`send` 不隐式启动。投递成功只表示已发送。连接中断且结果未知时，客户端不自动重发 |
| `send` 的参数校验 | 缺少正文或正文为空白时返回 `invalid_input`，不调用项目路由。现有 `lead(name, undefined)` 会走启动分支 |
| `every({ project, periodMs, body })` | 周期用整数毫秒表示。Host 统一拒绝小于 1,000 毫秒的周期，避免绕过当前 CLI 的最短周期限制 |

全屏终端用 `timeline(subscription, history)` 合并订阅和历史页。`loadEarlier()` 从已加载记录的最早边界向前补读，跳过仍有后续游标的空页。补读期间收到新快照时，客户端追加新消息，保留已经补读的历史和游标。相同 `id` 只显示一次，正文相同但 `id` 不同的消息分别保留。见[全屏终端操作](terminal.md#翻阅历史)。

[本机传输](../src/local.js)要求套接字目录归当前用户所有，组和其他用户都没有访问权限。默认路径为数据目录下的 `.host/rpc`。路径过长时改用 `/tmp` 下按用户编号和数据目录区分的私有目录。能连接的本机进程都受信任，共享全部操作权限。当前没有远程监听或按客户端划分的权限。

接入其他信任范围时，服务入口须从可信上下文取得调用者身份和权限，拒绝客户端自报权限。模型可通过 `lookup` 查询、`propose` 提议绑定或发信、`stopTask` 停止跟进指定任务，无法调用决定接口。[可信本地投递与 Webhook](events.md) 各自保留原有权限，事件令牌不能用于登录界面。远程操作默认拒绝，授权不足时返回 `forbidden`，不触发外部动作。

多端共享以同一用户、同一数据目录为界。根会话可能包含早先的回报和 `lookup` 结果。只有获准读取共享历史和全部查询视图的调用者，才能使用该会话的问答、简报、状态和历史接口。仅获准回复待决项的客户端不能借问答读取其他项目。

### 生命周期与多端一致性

- **进程**。[前台 Host](../src/host/server.js) 常驻。[自动启动的 Host](../src/host/launcher.js) 初始为临时进程。`chat` 发送 `attach` 后转为常驻，最后一个客户端退出也继续运行。临时 Host 在客户端和请求都清空后自动退出。`stop` 只向已有 Host 请求停止，回执不保证写锁已释放。
- **对话**。同一目录只有一个写入者。[提交与观察](conversation.md#提交与观察)规定排队和可见窗口。客户端断线不取消常驻 Host 上的对话。
- **传输**。[本机客户端](../src/local.js)发送的单次 JSON 请求上限为 16 MiB，按 UTF-8 编码计入行末换行符。响应可携带超过 16 MiB 的完整视图。Host 按客户端分别检查发送积压。下一次发送前若已有超过 16 MiB 的数据待写，只断开该连接，其他订阅不受影响。见[大列表订阅测试](../tests/host.test.js)。
- **重连**。正式环境的交互式聊天按下方的[恢复规则](#恢复本机订阅)重新订阅。全屏终端用[历史分页](conversation.md#历史分页)找回阅读位置。管道和一次性命令不自动重连。
- **提醒**。打开第二个客户端不会新增定时器。检查时机、并发去重和漏跑补发见[提醒规则](events.md#收件箱与提醒)。
- **收件箱刷新**。Durable 的会话观察无法感知其他进程对 `inbox.sqlite` 的直接写入。Host 单独检测这些变化，建立订阅时覆盖初次查询与开始监听之间的写入。重连或增量缺失时，用最新完整待决列表替换旧列表，丢弃过期响应。仅比较最大编号会漏掉另一端对旧记录的回复。
- **外部调用**。同一 Host 内同一项目的启动请求串行处理，后到的请求重新检查绑定。此约束不覆盖绕过 Host 的独立进程。Host 隔离 [Herdr 的同步调用](../src/adapters/herdr.js)，避免等待启动时阻塞其他端读取收件箱。异步等待后仍须满足[绑定复查条件](projects.md#联系条件)。

### 恢复本机订阅

[本机 SDK](../src/local.js) 的 `observe(dir, onState)` 要求数据目录已存在。SDK 记录初次解析的真实路径、设备号和 inode。重连时，入口软链改指不影响已选定的路径。如果该路径换成了另一个目录，或套接字目录不再由当前用户独占，观察就会终止。

Host 暂不可用时，SDK 间隔一段时间再连接，逐步延长间隔。即使用户显式停止了 Host，SDK 也只等待，不启动进程。

同步回调 `onState` 收到 `{ status: 'disconnected', error }` 时，客户端应停用旧连接。每次接入都先取得对话窗口和完整待决列表，再交付 `{ status: 'connected', client, conversation, inbox }`。任一订阅更新时，回调都带上两份最新视图。两份视图分别读取，不能据此推断它们来自同一笔事务。旧连接的迟到响应不再更新视图。

`observe` 返回观察句柄 `watch`。调用 `watch.stop()` 会取消等待并关闭当前连接。关闭当前 `client` 也会结束观察。正常结束时 `await watch.closed` 得到 `undefined`，异常终止时得到 `Error`。一次性连接 `connect(dir)` 仍在断线后结束。

SDK 只恢复订阅，不重发操作。`submit`、`start` 或 `send` 发出后丢失回执时，错误码为 `outcome_unknown`。`method` 和 `frameId` 标识原连接中的操作，不能跨连接去重。`submit` 另附原 `requestId`，供调用方核对。启动和发信需要单独核实结果。见[双端断线测试](../tests/host.test.js)。

### Chord 的适用范围

保留当前的 Chord 上下文依赖。客户端协议不要求各端实现 Chord 对象模型。升级 Durable、接入首个远程客户端或需要自行实现跨进程状态同步时，复核 [Chord 官方设计](https://github.com/earendil-works/pi/blob/main/packages/chord/docs/design.md) 与所用版本。比较同一组场景下的接入成本、原生 App 互操作、权限隔离和断线恢复，再决定是否采用其远程对象或传输层。

### 验收样本

以下是多端目标的验收样本。TUI 发送消息后，在回答中途打开 App，App 能看到当前进度。关闭 TUI 后，App 仍能收到最终回答。若 TUI 在收到受理回执前断线，用同一请求编号重试只产生一次提交。另发一条内容相同但编号不同的普通消息，则应独立受理。

以虚构待决项 `42` 为例。TUI 输入 `/reply 42 同意` 与 App 提交同一表单都应产生 `reply({ id: 42, body: '同意' })`。单端提交后再次查询，`42` 从待决列表消失，Lead 可以读取回复。若两端同时给出不同答案，只能有一次成功，另一端收到 `not_pending`。离线的 WebUI 重连后，即使没有新增回报，也应移除 `42`。

把同样的 `/reply 42 同意` 放进模型回答或事件正文，待决项仍未回复。上述样本可用模拟模型和临时数据库验证，无需终端或真实项目。[对话订阅测试](../tests/conversation.test.js)和[操作测试](../tests/operations.test.js)覆盖本机的部分行为。各端接入后仍须分别验证。
