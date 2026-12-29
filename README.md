# Neruko

你跟 Neruko 聊，她把各项目需要你判断的事情集中起来。角色设定在 [NERUKO.md](NERUKO.md)。

使用 Node.js 24 或更新版本，首次运行 `npm ci`，之后运行 `npm start`。默认读取 `~/.pi/agent/models.json` 中 `providers.magpie` 的 `openai-completions` 配置和直接填写的 API key。默认模型为 `codex/gpt-6.3-astra`。可通过 `NERUKO_MODELS` 和 `NERUKO_MODEL` 改用同格式的配置文件和其他模型。

## 许可证

Neruko、初始化工具和仓内随附的通用、研发及运营模板均采用 [MIT 许可证](LICENSE)。第三方写作资料保留[原作者声明与许可](specs/writing/sources.md)。

## 在新项目启动 Lead

在本仓运行 `just harness init ../my-app software`，进入目标目录执行 `node .lead/check.mjs`，然后在 Pi 中输入 `/skill:lead`。可选通用、研发或运营模板。详见[项目 Lead 模板](harness/README.md)和[维护流程](workflows/templates.md)。

## 代码布局

运行代码在 [src/](src/)，其中 [core/](src/core/) 管理项目、收件箱和自动化，[adapters/](src/adapters/) 对接 Herdr 和 HTTP。测试在 [tests/](tests/)，工程脚本在 [scripts/](scripts/)。仓根的 `neruko.js` 保留原有启动方式。新增模块时查阅[代码布局约定](specs/layout.md)。

## 让 Neruko 参与自己的研发

在仓根打开 Pi，输入 `/skill:lead` 进入研发 Lead 会话。已有 Pi 会话可先用 `/reload` 刷新。Lead 会根据[角色分工](specs/lead.md)分派调研、实现、验证、写作和独立评审。开发入口见 [AGENTS.md](AGENTS.md)，运行 `just check` 核对骨架并执行测试。

在 Neruko 的聊天窗口输入 `/self` 登记本仓，再用 `/start neruko-dev` 启动独立研发 Lead。确认就绪后用 `/send neruko-dev 需求` 交接。登记、启动、发信是三个独立动作。按[自用演练](workflows/dogfood.md)指定任务号和回报目录，确保两边使用同一收件箱。切换版本前先独立验证。

## 试用

启动后可以直接聊天，输入 `/help` 查看命令，`/quit` 退出。重启后继续同一段对话。下面是一段可以在对话里逐行执行的示例，`demo` 仅用于演示。

```text
/register demo local /tmp
/subscribe demo ci.failed ask
/emit demo ci.failed build-17 发布前的测试失败了，是否推迟发布？
/every demo 3600 复查发布状态
现在 demo 登记在哪里？有哪些订阅和提醒？
/brief
```

用 `/inbox` 查看最近 20 条原始记录。`/reply 1 推迟发布` 保存决定，编号以收件箱为准。`/timers` 查看定时器，`/cancel 1` 按定时器编号取消。`/unsubscribe demo ci.failed` 取消订阅。示例会写入本地数据库，想隔离试用可运行 `NERUKO_HOME=$(mktemp -d) npm start`。

## 五项能力

### 1. 对话

`pi-durable` 保存会话。模型通过只读工具 `lookup` 按需查询项目、订阅、提醒、待决项和近期回报。`/brief` 整理待决项，`/status` 额外汇总最近 20 条。只有命令能更改配置、启动或联系 Lead。CLI 入口为 `node neruko.js ask '今天有什么事？'`。同一数据目录只允许一个对话进程。

### 2. 项目登记

项目名是稳定标识，机器和绝对路径用于启动，Herdr 地址是当前绑定。安装 `hc` 后用 `/discover` 查找在线 Pi，`/adopt blog laptop/t123` 能从指定会话自动填入机器和目录。地址仅作示例。同目录的多个 Pi 可能承担不同角色，需要选择实际的 Lead。

离线项目可用 `/register blog laptop /Users/me/dev/blog` 登记。本机用 `local`。`/projects` 列出登记信息。再次登记同名项目会清空原地址，保留订阅和定时器。项目名使用字母、数字、下划线、点或短横线，以字母、数字或下划线开头。

- `/start blog` 复用绑定的在线 Pi，找不到时在登记目录通过 `hc run` 启动 `pi /skill:lead`。目标机需装有 Pi，项目需提供 lead 技能。返回终端地址仅表示进程启动。
- `/send blog 请汇总待审事项` 向已绑定的在线 Pi 发消息。发送前核对机器与目录。`/reply` 只保存在本地，`/send` 才会向会话发送内容。

### 3. 订阅

`/subscribe blog hc.blocked ask` 将该项目的阻塞事件列为待决。`/subscribe blog hc.done info` 只留档。`/subscriptions` 查看规则。一个项目可有多条订阅，也可完全不订阅。项目名和事件名精确匹配，同一对名称再次订阅会更新处理方式。只处理到达时已订阅的事件，已接收的事件按项目、事件名、来源 ID 去重。

Herdr 负责发现在线会话，SQLite 保存离线项目和个人偏好。将来如需多台 Neruko 共享服务发现，可让 Lead 自报身份，通过 etcd 租约发布在线地址。离线项目仍需保留启动资料，订阅也应独立保存。

### 4. 事件钩

以下命令在另一个终端运行，使用相同的 `NERUKO_HOME`。对话里的斜杠命令通常也可写成 `node neruko.js 命令 参数`。

- `node neruko.js watch blog` 只读监听已绑定会话，转换 `hc.working`、`hc.idle`、`hc.done`、`hc.blocked`、`hc.error`、`hc.turn` 和 `hc.finished`。只接收状态，不读取回复正文。每个项目单独运行，断线或重绑后需重新启动，离线期间的事件不回放。
- `node neruko.js emit blog ci.failed build-17 '测试失败'` 供本机脚本调用。Webhook 使用相同的事件格式和订阅规则。
- 原有 `node neruko.js report blog ask '需要决定'` 是可信本地进程直接投递的消息，绕过订阅。`node neruko.js replies blog` 读取已答复记录，按编号去重。

下面的例子在本机启动 HTTP 入口。先登记 `blog` 并订阅 `ci.failed`，再在同一个 shell 执行。

```sh
export NERUKO_TOKEN=$(openssl rand -hex 32)
node neruko.js serve &
server=$!
# 等待终端显示监听地址后执行
curl -sS http://127.0.0.1:8787/events \
  -H "Authorization: Bearer $NERUKO_TOKEN" -H 'Content-Type: application/json' \
  -d '{"project":"blog","topic":"ci.failed","id":"build-18","body":"测试失败"}'
kill "$server"
```

入口只监听回环地址。`NERUKO_PORT` 可改端口，令牌至少 24 字符，请求体最大 64 KiB。响应中的 `accepted`、`duplicate`、`ignored` 分别代表接收、重复、未订阅。当前接受约定的 JSON，需要适配器才能处理 GitHub 原生签名和载荷。

### 5. 定时器

`/at blog 2027-01-01T09:00:00+08:00 检查发布结果` 创建一次性提醒。`/every blog 3600 检查发布结果` 从现在起按固定秒数重复。`/timers` 显示 UTC 到期时间和毫秒周期。定时器直接写入待决列表，按收件箱编号 `/reply` 可标记处理。不会运行任意命令或自动调用模型。

对话和 `serve` 每秒检查一次。也可用系统调度器运行 `node neruko.js tick`。全部进程退出时不会唤醒机器，下次启动补发到期提醒。同一周期定时器错过多轮只补一条，后续保持原节奏。当前不支持日历 cron 表达式。

## 数据与验证

默认目录 `.data/` 已从 Git 排除。`chat.sqlite` 存储对话，`inbox.sqlite` 存储项目、回报、规则、去重记录和提醒，`writer.sqlite` 用于对话写锁。数据库为本地明文。对话和查询结果会发送给所配置的模型。仅供同一可信用户使用，项目名不提供身份认证。

`npm test` 使用隔离目录、模拟模型和本地 HTTP 服务。Herdr 启动与发信使用模拟命令，不会联系实际项目。
