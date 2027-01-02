# Neruko 使用指南

## 启动与配置

本机服务（Host）需要 Unix 域套接字和 Node.js 24 或更新版本。首次使用时在仓根运行 `npm ci` 安装依赖。默认读取 `~/.pi/agent/models.json` 中 `providers.magpie` 的 `openai-completions` 配置和直接填写的 API key。默认模型为 `codex/gpt-6.3-astra`。可通过 `NERUKO_MODELS` 和 `NERUKO_MODEL` 改用同格式的配置文件和其他模型。

在仓根运行以下命令。多个终端使用同一数据目录时，共享一个 Host、一段对话和一个收件箱。默认目录是仓根的 `.data/`，已从 Git 排除。要更换目录，可在各终端将 `NERUKO_HOME` 设为同一个绝对路径。

| 操作 | 命令与结果 |
| --- | --- |
| 进入对话 | `npm start` 或 `node neruko.js chat` 自动启动或复用本机 Host。输入 `/quit` 只退出当前客户端，Host 继续处理对话和提醒 |
| 在前台运行服务 | 没有 Host 时运行 `node neruko.js host`，看到进程编号后从另一个终端进入对话 |
| 执行一次命令 | `node neruko.js pending` 列出全部待决项。若没有 Host，命令会启动临时 Host。客户端都断开且请求处理完后，临时 Host 自动退出。期间有 `chat` 接入或存在启用的每日计划则转为常驻 |
| 停止共享服务 | 确认其他终端不再使用后，运行 `node neruko.js stop`。提示只表示已请求停止，所有客户端都会断开。没有 Host 时此命令报错，不启动服务 |

模型配置由 Host 读取。更换配置或人格后，等原 Host 退出，再用新配置启动。交互式聊天断线后会等待原数据目录的 Host 恢复。若已停止 Host，可在另一终端用同一目录运行 `node neruko.js host`。等待中的终端不会自行启动服务。

离线时可以继续编辑。除 `/quit` 外，按 `Enter` 会保留草稿。恢复连接后，确认内容再按 `Enter` 发送。全屏聊天会尝试找回正在阅读的消息。若提示「原记录不可用」，按 `Ctrl+End` 回到最新消息。草稿只保留在当前终端进程中，退出后不会恢复。

重连时若提示数据目录已改变或通信目录权限不符，聊天会结束。重新进入前，请先核对 `NERUKO_HOME` 的指向，以及通信目录的所有者与访问权限。

已发出的操作不会自动重试。如果提示「结果未知」，请先核对对话或项目状态，尤其要确认 `/send` 是否已经送达。

独立安装时，合并代码不会改变已经运行的 Host。维护者可在研发仓运行 `just deploy-status` 查看入口和运行版本，按[本机更新流程](workflows/deploy.md)准备、启用或回退版本。新版 Host 首次[打开对话](src/host/runtime.js)时读取安装版的[人格](src/agent.js)。已打开的对话不会随研发仓文件变化而重新加载人格。

受监管的安装版全屏窗口会在重连后尝试自动更新。等回答结束、队列清空，清除选区后，停止输入和滚动至少 2 秒。确认弹窗可以先收起，保留待确认项。切换时会带上草稿、光标和阅读位置，无需先退出。若提示已恢复旧 TUI，当前界面仍用旧版。输入框没有草稿时，用 `/version` 对照「已部署」、Host 和当前 TUI 的完整版本号。「已部署」指安装入口。

## 体验指定的功能

平时输入 `neruko` 进入正式对话。只有你指定某项功能需要预览时，研发 Lead 才会启动独立的预览 Host。收到预览通知后，在配好全局入口的 Mac 上输入 `neruko preview`，也可以在研发仓运行 `just preview-chat`。预览未启动时，命令会提示你先启动预览，不会进入正式对话。

先看输入框上方的 `PREVIEW`、模式和短版本号。逐行终端在开屏显示这些信息。`demo` 使用本机模拟模型，带有 300 条虚构消息和 3 件待决。试试 `PgUp`、`/brief` 和 `/reply 2 灯塔`。`live` 使用配置的真实模型，预览对话会发送给模型，可能产生费用。两种模式分别保存体验数据，均禁止登记、启动或联系真实项目。

`/quit` 只退出当前预览窗口。预览更新后需要重新打开窗口，同一模式会保留已保存的体验记录。预览连接中断时窗口也会退出，未发送的草稿不会保留。启动、停止和重置见[按需预览](workflows/change.md#按需预览)。

## 终端偏好

要单独启用 One Dark，在仓根的 `.data/terminal.json` 中设置 `theme`。如果设置了 `NERUKO_HOME`，文件位于该目录下。已有文件时只修改需要的字段。

```json
{ "theme": "one-dark" }
```

用 `/quit` 退出后，在仓根运行 `just dev` 或 `npm start` 重新进入。无需重启 Host。偏好只在交互式聊天启动时读取，管道和一次性命令跳过此文件。

默认主题 `system` 用终端基础色高亮回答中的 Markdown 和代码，普通正文沿用终端前景色。`one-dark` 使用 [One Dark](https://github.com/atom/one-dark-syntax/blob/master/styles/colors.less) 配色。默认用户气泡使用主题背景色，气泡外保留终端背景。真彩终端显示指定 RGB，256 色和基础色终端使用近似色。选择 `mono`、设置非空的 `NO_COLOR` 或终端无颜色支持时，不输出主题颜色。

要把标志改成红色并保留其余 One Dark 配色，只覆盖 `colors.logo`。

```json
{
  "theme": "one-dark",
  "colors": { "logo": "#E06C75" }
}
```

| `colors` 下的字段 | 用途 | One Dark |
| --- | --- | --- |
| `logo` | 开屏标志 | `#C678DD` |
| `neruko` | Neruko 名称、回答标签与气泡边框 | `#C678DD` |
| `user` | 用户气泡边框与输入提示符 | `#61AFEF` |
| `userText` | 用户圆角和方角气泡内的文字 | `#D7DAE0` |
| `userBackground` | 用户圆角和方角气泡内的背景 | `#303B4B` |
| `info` | 回答中、无待决项 | `#56B6C2` |
| `warning` | 排队和待决提醒 | `#E5C07B` |
| `error` | 回答失败提示 | `#E06C75` |

颜色可写成 `#RRGGBB`，也可引用终端的 `black`、`red`、`green`、`yellow`、`blue`、`magenta`、`cyan`、`white`。设置 `default` 会沿用终端对应的前景色或背景色，删除该字段会恢复所选主题的颜色。顶层的 `"logo": false` 只隐藏标志。全屏输入光标用主题 `fg` 反显当前字符或行尾空格。保存 `terminal.json` 后，正在运行的全屏界面会重新读取 `theme` 和 `colors`，其他偏好在下次启动时生效。

文件缺失时使用默认设置。文件无法读取或解析时会提示并使用默认设置。已知字段的值无效时，只对相应项回退。

### 对话气泡

全屏聊天默认把你的消息放在右侧圆角气泡里。文字与边框之间留有空隙，彩色终端还会用主题背景色填充气泡。气泡上下各留一行空白，连续两条用户消息之间只留一行。Neruko 的回答靠左，使用[无边框的 Markdown 排版](#翻阅和高亮回答)。已有的显式布局设置继续生效。要恢复两侧无框的布局，在 `terminal.json` 中设置 `"bubbles": { "user": "plain", "neruko": "plain" }`。

在 `bubbles` 中设置 `"namePosition": "border"`，可像 `just bubbles petal` 一样把 Neruko 的名字放在圆角或方角气泡的上边框，正文从框内第一行开始。删除该项或改为 `"inline"`，名字会回到正文前。使用 `border` 时，如果没有边框或窗口窄于 14 列，名字会回到正文前。

要让 `▐ Neruko:` 和回答首行并排，后续行不带色条，在 `bubbles` 中设置 `"neruko": "plain"`、`"namePosition": "inline"` 和 `"heading": "▐ Neruko:"`。

全屏聊天的底部输入框显示 `>`。使用 `"user": "rail"` 时，`userRail` 可选 `▐`（默认，填右半格）、`▌`（填左半格）或 `>`。在 `bubbles` 中设置 `"userAlign": "left"` 可让双方都靠左，用户的 `rail` 色条也会移到文字左侧。删除该项或改为 `"right"` 恢复默认对齐。要让 Neruko 的名字单独高亮一行并保留右侧圆角气泡，在 `terminal.json` 中设置 `bubbles`。`above` 把标题放到正文上方，`heading` 是这行文字，省略时显示 `Neruko`。

```json
{
  "theme": "one-dark",
  "bubbles": {
    "user": "rounded",
    "neruko": "plain",
    "namePosition": "above",
    "heading": "(O_O) Neruko"
  }
}
```

用本机浏览器直接打开仓库里的[气泡预览页](assets/bubbles.html)，可以收藏和筛选十二套示例，查看并复制每套配置。页面模拟了 Powerline 字形，实际效果取决于终端字体。

在仓根运行 `just bubbles` 可依次查看十二套示例在本机终端的显示效果。用 `just bubbles rail` 可单独查看一套。预览读取示例文件，使用虚构对话，不连接 Host，也不修改个人配置。

用 `just bubbles --long` 对照 Rail 和 Petal 的中英混排、表格与代码。只看一套时用 `just bubbles petal --long` 或 `just bubbles rail --long`。也可以下载[长对话对比页](assets/rail-petal-long.html)在浏览器中切换列宽，或查看 [80 列截图](assets/rail-petal-long.png)。

![十二套对话气泡对比](assets/bubble-previews.png)

| 示例配置 | 你的消息 | Neruko 的回答 |
| --- | --- | --- |
| [soft](examples/bubbles/soft/terminal.json) | `rounded` 圆角 | `plain` 无边框 |
| [powerline](examples/bubbles/powerline/terminal.json) | `powerline` 右侧分隔符 | `powerline` 名称后加分隔符 |
| [rail](examples/bubbles/rail/terminal.json) | `rail` 右侧色条 | `rail` 左侧色条 |
| [framed](examples/bubbles/framed/terminal.json) | `rounded` 圆角 | `square` 方角 |
| [mist](examples/bubbles/mist/terminal.json) | `plain` 无边框 | `plain` 无边框 |
| [orbit](examples/bubbles/orbit/terminal.json) | `rounded` 圆角 | `rail` 左侧色条 |
| [echo](examples/bubbles/echo/terminal.json) | `plain` 无边框 | `rail` 左侧色条 |
| [petal](examples/bubbles/petal/terminal.json) | `rounded` 圆角 | `rounded` 圆角，名称嵌入上边框 |
| [signal](examples/bubbles/signal/terminal.json) | `rail` 右侧色条 | `powerline` 名称后加分隔符 |
| [ink](examples/bubbles/ink/terminal.json) | `square` 方角 | `plain` 无边框 |
| [luna](examples/bubbles/luna/terminal.json) | `powerline` 右侧分隔符 | `rounded` 圆角 |
| [ember](examples/bubbles/ember/terminal.json) | `plain` 无边框 | `square` 方角 |

两侧可分别选用表中的任意样式。`powerline` 需要支持 Powerline 字形的字体。窗口窄于 14 列时自动隐藏装饰，拉宽后恢复。将喜欢的示例中的 `bubbles` 或 `colors` 合并到自己的配置后，用 `/quit` 退出并重新运行 `just dev`。

## 在新项目启动 Lead

在本仓运行 `just harness init ../my-app software`，进入目标目录执行 `node .lead/check.mjs`，然后在 Pi 中输入 `/skill:lead`。可选通用、研发或运营模板。详见[项目 Lead 模板](harness/README.md)和[维护流程](workflows/templates.md)。

## 让 Neruko 参与自己的研发

在仓根打开 Pi，输入 `/skill:lead` 进入研发 Lead 会话。已有 Pi 会话可先用 `/reload` 刷新。Lead 会根据[角色分工](specs/lead.md)分派调研、实现、验证、写作和独立评审。开发入口见 [AGENTS.md](AGENTS.md)，运行 `just check` 核对骨架并执行测试。

在 Neruko 的聊天窗口输入 `/self` 登记本仓，再用 `/start neruko-dev` 启动独立研发 Lead。已有 Lead 会话可在研发仓用 `/reload` 刷新，再输入 `/skill:lead` 加载更新后的技能。确认就绪后可在聊天中委托，也可用 `/send neruko-dev 需求` 原样发送，手写正文时请写明交付范围。登记、启动、发信是三个独立动作。按[自用演练](workflows/dogfood.md)指定任务号和回报目录，确保两边使用同一收件箱。切换版本前先独立验证。

## 试用

以下虚构示例会写入本地数据库。如需隔离试用，在新开的 shell 中先运行 `export NERUKO_HOME=$(mktemp -d)`，确认变量指向新目录后运行 `npm start`。进入对话后可用 `/help` 查看命令，或逐行输入以下内容。

```text
/register demo local /tmp
/subscribe demo ci.failed ask
/emit demo ci.failed build-17 发布前的测试失败了，是否推迟发布？
/every demo 3600 复查发布状态
现在 demo 登记在哪里？有哪些订阅和提醒？
/brief
```

交互终端会提示待决数量变化。用 `/pending` 查看全部待决项，用 `/inbox` 查看最近 20 条原始记录。`/reply 1 推迟发布` 保存决定，编号以收件箱为准。`/timers` 查看定时器，`/cancel 1` 按定时器编号取消。`/unsubscribe demo ci.failed` 取消订阅。若用了隔离目录，在 `/quit` 后用同一个 shell 运行 `node neruko.js stop`，然后关闭试用的 shell。

## 五项能力

### 1. 对话

在支持全屏的终端里，输入框固定在底部。你发出的消息默认使用[右侧圆角气泡](#对话气泡)，Neruko 的回答靠左。多行消息在各自的消息块内左对齐。按 `Shift+Enter` 在光标处换行，按 `Enter` 发送整段消息。如果终端把这两个按键都当作回车，可用 `Alt+Enter` 换行。多行输入框向上扩展，最多占半屏。单行过长时，输入框会跟着光标横向移动。退出后恢复进入前的终端画面。

没有选中文字时，按一次 `Ctrl+C` 清空整个草稿，输入框为空时也会留在聊天里。500 毫秒内连续按两次 `Ctrl+C` 退出聊天。按其他键会取消连按计时。清空草稿和退出都不会中止正在生成的回答。

#### 翻阅和高亮回答

下方动画沿用录制时的布局，演示翻阅和回答状态。

在全屏聊天中，用滚轮、触控板或 `PgUp` 向上翻到已加载的开头，终端会自动补读更早的消息，保留阅读位置和草稿。看到「读取失败，上翻重试」时，再向上翻一次。「已到开头」表示没有更早的消息。

消息超过一屏时，滚动条默认隐藏。在正文里滚动或用键盘翻页，最右一列会出现细轨道和滑块。把鼠标移到这一列，滑块会变宽。移开后立即变细。停止滚动或移开约一秒后，整条隐藏。连续滚动会延长显示时间，悬停和拖动期间保持放大。显隐和放大都不会改变正文宽度或换行。点击轨道可以定位，按住滑块拖出这一列仍能上下滚动，松开结束拖动。

在[本机实测配置](specs/terminal.md#悬停滚动条)下，轨道、滚动滑块和悬停滑块分别宽 1、3、9 个逻辑像素，点击范围始终是一列。图形滑块沿用头像的 Kitty 图形协议确认，需要真彩色和明确的 RGB 前景色。关闭头像、未收到确认或颜色不满足条件时，改用 `│`、`┃`、`█`。换字体或缩放后，实际笔画宽度可能不同。

终端或复用器不转发无按键移动时，滚动仍会显示细条，悬停无法放大。只要能转发鼠标按键，仍可在最右一列按下定位、拖动，松开后变细再隐藏。没有鼠标报告时可用下表中的键盘操作。向上翻阅时，收到新回答会提示「有新消息」，不会把你拉回底部。滚到底部或提交消息后恢复跟随。

| 操作 | 快捷键 |
| --- | --- |
| 上下翻页 | `PgUp`、`PgDn` |
| 跳到上一个或下一个问题 | `Ctrl+Shift+↑`、`Ctrl+Shift+↓` |
| 跳到已加载的开头或回到最新 | `Ctrl+Home`、`Ctrl+End` |
| 加速滚动 | 按住 `Alt` 滚动，移动距离为平时的 5 倍 |

本机 macOS 每次滚轮事件移动一行。其他系统和 SSH 会话会根据滚动速度加速。

#### 拖选和复制文字

在全屏聊天中，按住鼠标左键拖选，文字会反显。可以从上往下选，也可以从下往上选。例如，从回答里的代码拖到输入框，就能一并选中途经的提示和草稿。姓名、标题、表格内容、任务回报、错误、状态、版本和按钮文字都能选。弹窗打开时只能选当前页的文字。拖选弹窗中的「确认」或「取消」不会处理待决项。

行首、行尾、短行右侧和消息之间的留白都可以作为拖选起点或终点。例如，从「春夏秋冬」上方的空行拖到「夏」，选中「春夏」。从这一行右侧的空白向左拖到「秋」，选中「秋冬」。正文中的空格、代码缩进和段落空行会保留，气泡周围的留白不会复制。消息超过一屏时，在最右一列按下仍会操作滚动条。

松开鼠标会自动复制一次。单击或只选中空白不会复制。系统剪贴板工具报告成功时，右上角会显示约一秒 `Copied!`。要再次复制，可以重新拖选，或在选区仍反显时按 `Ctrl+C`。此时传给应用的 `Ctrl+C` 只复制，不会清空草稿、退出或收起弹窗。要恢复原操作，先单击普通文字清除选区。

如果终端把 `Cmd+C` 传给应用，也可以用它复制。即使按键被终端截获，松开鼠标仍会自动复制。分隔线始终保持原样，不显示复制按钮或快捷键。终端自己的选区与 Neruko 的反显选区相互独立。

只复制当前屏幕上选中的可见文字，保留原有换行，接回自动折行，略去气泡边框、表格线和颜色控制码。弹窗遮住的内容、草稿滚出输入框的部分和未显示的消息不会复制。单击普通文字、继续编辑或滚动会清除选区。若刷新使选中的文字或位置改变，请重新拖选。

本机优先使用系统剪贴板工具。SSH 会话或本机工具不可用时，界面会提示「已发送 OSC 52」，能否粘贴取决于终端和复用器是否允许写入剪贴板。部分终端可以按住 `Shift` 使用原生选区。要让终端自行处理鼠标，在 `terminal.json` 顶层设置 `"mouse": false`，翻页和跳转键仍可用。

#### 回答排版

只有全屏聊天中的 Neruko 回答使用 Markdown 排版。开启彩色高亮时，终端隐藏已识别的粗体、斜体、删除线和行内代码标记，保留标题的 `#` 和代码块围栏。表格按可用宽度对齐、换行，空间不足时按普通文本显示。无色模式或设置 `"highlight": false` 时保留行内标记，表格仍随窗口宽度调整。对话记录保留原文。

代码块按围栏上标明的语言高亮，例如 `ts`、`python`、`bash` 和 `diff`。没有标明语言、语言无法识别或超过 64 KiB 的代码块按普通代码显示。用 `"highlight": false` 可单独关闭回答高亮，保留名字和气泡的颜色。也可以在 `colors` 中单独覆盖 `heading`、`inlineCode`、`keyword`、`string` 和 `comment` 等颜色。

终端无法提供行列数或 `TERM=dumb` 时沿用逐行显示。逐行模式只显示最近 100 条原始记录中的可见消息和后续更新，不支持向前补读。

在仓根运行 `just history-demo` 可以离线体验翻阅。试着写下半句草稿，用 `PgUp` 翻到几天前的消息，再按 `Ctrl+End` 回到最新消息。按 `Ctrl+C` 清空草稿后，输入 `/quit` 退出。演示使用虚构消息，退出后不保存。

#### 回答状态

彩色全屏终端默认显示四行高的 Neruko 和黑猫，双手和猫爪搭在输入分隔线上。黑猫先抬眼，Neruko 随后侧目、眨眼。开始打字时，黑猫先看向草稿光标，Neruko 慢半拍跟上。左右移动光标或换行时，她们会跟着看。打字和停笔时，她们会错开眨眼，睁眼后继续看向光标。清空草稿后恢复待机。终端确认支持 Kitty 图形协议后会显示透明像素图。未收到确认时显示彩色字符版。即使外层终端支持图片，中间的终端复用器也可能无法转发图片。[查看打字动画](assets/neruko-watching.gif)

在 `terminal.json` 顶层设置 `"avatar": false`，重开 `just dev` 即可恢复[单行待机动画](assets/neruko-idle.gif)。单色模式和窄小窗口也会退回单行，空间不足时优先保留正文和草稿。

发送消息后，四行形象留在分隔线上。Neruko 抬眼思考，收到新正文时才开口。高速出字时，她会交替使用大小嘴型，保留清楚的开合动作。遇到逗号短暂停顿，句末停得久一些。连续到达的标点不会反复延长同一次停顿。出字停下时她会闭嘴，眨眼不受影响。旁边的「正在思考」和「正在回答」用 `.`、`..`、`...` 循环表示进度。回答期间输入下一条消息，她和黑猫仍会看向光标。单行模式继续在问题下方显示状态表情。[查看完整对话动画](assets/neruko-conversation.gif)

全屏终端在输入框下方固定显示状态栏。左侧显示运行状态、可查到的在线 Agent 数量，以及非零的排队和待决数量。右侧显示 Host 和 TUI 的版本，空间不足时优先保留左侧信息。在线数量来自定期发现的 Pi 会话和直连，可能包含未绑定的会话。可以继续输入，后续消息排队等待。用 `node neruko.js ask '今天有什么事？'` 单次提问，命令会等待回答。

上一轮模型回答失败时，交互终端会提示一次并继续显示排队数量。如果你等待的请求还在排队，`wait` 会报 `queued_after_failure`，终端会提示请求编号。原请求仍在队列中，无需重发。输入一条新消息即可继续处理。要清空队列，用 `/abort`，这也会中止当前回答，影响所有终端。只想离开时用 `/quit`。

模型通过只读工具 `lookup` 按需查询在线 Agent、项目、订阅、提醒、待决项和近期回报。`/brief` 整理全部待决项，空时不调用模型。`/status` 额外汇总最近 20 条回报。在聊天中，Neruko 可以向已绑定的 Lead 发信、提议绑定和停止跟进指定任务。她不能代你确认弹窗、修改配置或启动 Lead。

#### 每日计划

可以说「登记本机 work，目录是 ~/dev/jwu/work」。在全屏终端按 Ctrl+G 核对位置。登记只保存位置，不启动 Lead。确认后再说「每天 23:50 在 work 执行 /daily-note」，核对目录、时间和命令后确认持续授权。输入 `/plans` 或问「下次什么时候执行」，说「停用 work 的日记计划」并确认即可停止后续调度。

可信本机管理命令直接生效。先核对登记结果，再用实际绝对路径确认。当前只支持这一条计划。

```sh
neruko record-project work local ~/dev/jwu/work
neruko daily-enable work 23:50 /daily-note --confirm-path "$(realpath ~/dev/jwu/work)"
neruko plans
neruko daily-disable 1
```

`loaded` 表示调度器已加载，`enabled` 表示计划已启用。首次从启用后的下一个本机 23:50 开始。请保持机器唤醒、Host 运行。到点只用专属 Pi，普通会话不受影响。Pi 使用本机模型和工具，只加载指定的项目命令模板，禁用扩展、技能和 MCP。需要这些能力的模型或任务可能失败。错过不补跑，改绑或模板变化会阻止发送。用 `neruko inbox` 查结果。执行回合结束仍需核实日记内容。结果未知会自动停用，请先核对再重新启用。停用不会撤回已发送的命令。

#### 立即执行

可以说「在 work 立即执行 /daily-note 01-03」。按 Ctrl+G 核对目录、日期和命令。短屏时先翻到末页再确认。此处只授权一次，无需开启持续计划。省略日期表示今天，月日按本机当年解析，跨年请写完整日期。当前只允许本机 work 的 `/daily-note`，不支持未来日期或附加指令。

文件已存在也会执行。无论日志只有默认开场白还是已有正文，Pi 都按项目模板在原文上编辑。手动与计划按目标日期去重。执行中、已调用或结果未知时沿用原编号，不再发送。旧 `existing` 只查过文件，仍可重新提议并单独确认。当天已调用后，计划从次日继续。已发出的命令不受后来停用计划影响。

用 `/runs` 或 `neruko runs` 查看最近 20 次记录。用 `neruko run-result <运行编号>` 对照当时的文件证据和当前结果。`invoked` 的 true、false、null 分别表示已调用、未调用、无法确认。对照 `before` 与 `artifact` 的摘要判断文件是否变化，`observed` 是复查时的状态。`placeholder` 表示日志还是默认开场白。`completed` 表示命令回合正常结束并核实日志变化，仍需自行检查内容。旧版本的 completed 只说明回合结束，缺少文件证据时请核对原件。`unverified` 或 `unknown` 时先核对目标文件和回执，不重发。

用 `neruko run-check work /daily-note 01-03` 只读查询。此命令只连接运行中的 Host。`eligible` 为真表示当前可申请，不会创建待决或执行命令。下面的命令会授权 Pi 创建或更新日记，须明确确认目标日期、真实目录和更新权限。旧 `--existing-only` 已失效。

```sh
neruko run-now work /daily-note 2027-01-03 --confirm-date 2027-01-03 --confirm-path "$(realpath ~/dev/jwu/work)" --confirm-update
```

#### 确认绑定和发信

以下示例使用虚构任务。假设 `neruko-dev` 已绑定且在线，你说「希望你的 TUI 支持多行输入」，Neruko 就可以整理需求，直接发给研发 Lead。只想讨论时可以说「先比较方案，别发给 Lead」。

新委托 `neruko-dev` 开发功能、调整界面或修复缺陷时，Neruko 会把验收后部署到本机并核验效果写进原任务。研发 Lead 负责执行，你无需再发一次「部署」。只想要设计或调研，或希望「先修好，暂不部署」，在委托时说明即可。旧任务和待确认请求仍按原文处理。需要确认的操作仍会弹窗，推送到远端另行决定。

如果你已决定实施，只差从两个方案中选一个，回复「选 B，参考 Pi」就够了。Neruko 会把选定方案和参考对象写进任务，Host 原样发送她整理的正文。项目或动作不清楚时，她会先问你。

如果旧绑定缺少身份信息，例如旧版 Herdr 绑定没有记录会话创建时间，发信仍需手工确认。重新核对并绑定在线会话后，普通消息才可直接发送。

委托成功后，常驻 Host 会自动跟踪任务。Lead 通过直连或本机收件箱回报时，能唯一关联任务编号的完成、阻塞、失败和待决结果会交给 Neruko 单独验收。原委托和回报证据会发给配置的模型。全屏聊天中，每项独立任务各有一块[播报](specs/task-briefs.md)。标题依次显示回报号、项目、任务编号和状态，例如 `#42 neruko-dev DEP-14~15 回报已部署`。下一行说明结果、限制或需要你决定的事。后续回报更新同一块，阻塞、失败和待决会标出 ⚠。看到「已验未部署」时，当前窗口还用不上这次改动。按标题开头的 `#编号` 在 `/inbox` 对照近期原文，用 `/pending` 查看待决。你可以继续编辑草稿。模型不可用时显示原回报摘要。验收依据是 Lead 提供的证据。对于[本机上线](specs/lead.md#本机上线)，Lead 还要核实入口、Host 和当前 TUI 的版本并验证功能。若当前窗口仍未切换，原播报会说明阻塞原因。详见[任务事件](specs/task-events.md)。

聊天中直接派发成功的任务，Neruko 验收后最多会主动联系原 Lead 一次，索取测试证据、询问进度，或提醒原项目名、任务号和派发时间。跟进结果也会验收。Herdr 收到跟进后，用同一终端提交结构化回报，按消息中的提示填写 `taskId` 和 `eventId`。需要你决定或扩大范围时，Neruko 会提示你。用 `/pending` 查看 Lead 提出的问题。通过 `/send`、独立命令或弹窗确认发送的单次请求只展示验收结果，不会自动追问。若提示跟进未确认送达，请先向原 Lead 核实。重启不会自动补发。

隔几轮再说「问问多行输入的进度」「看看测试证据」或「输入方式可以参考 Pi」也可以。Neruko 会查投递回执，按原任务号询问进度、索取证据或整理补充信息发给原 Lead，避免重复派发。结果未知时先向对方核实。

说「先别跟进多行输入了」，Neruko 会停下，可以按任务号撤销这项任务的后续跟进。其他任务不受影响。已发出的消息无法撤回，Lead 可能仍在工作。要中止所有终端的当前回答并清空排队输入，用 `/abort`。

绑定或改绑、破坏数据、改变权限、外发敏感信息和产生费用的操作需要弹窗确认。比如说「把 t123 绑定为 blog 的 Lead」。全屏终端会在聊天上方显示原因、影响、项目、地址、机器和目录。替换绑定时还会显示原来的目标。

请先核对收件人和正文。用滚轮或 `PgUp`、`PgDn` 在弹窗内翻页。发信可在任意页按 `Enter` 确认。立即执行时，`Enter` 在末页确认，在前面各页翻页。按 `Esc` 取消。想保留请求时，先清除文字选区再按 `Ctrl+C` 收起，之后用 `Ctrl+G` 查看或轮换。关窗后原草稿和光标保留。聊天中回复「同意」不会批准弹窗。

每次确认只执行展示的这一项。多个终端共用同一份请求，先提交的决定生效。目标变化时需重新核对。发送回执只表示消息已投递。逐行终端、管道和旧版界面不能确认，请在同一数据目录打开新版全屏聊天。预览不开放真实操作。

### 2. 项目登记

可以直接问「帮我看看 t123 是哪个项目的 Agent」。Neruko 能查询在线候选和指定地址，无需你粘贴会话列表。查询结果中的地址、目录、状态和项目名可能会发给当前模型。她不能读取别的终端画面。在线只说明可以找到该会话，谁是 Lead 仍由你确认。

用 `/discover` 列出本机直连和 Herdr 提供的候选。装有 `hc` 时，`/discover t123` 会核对指定会话的前台工作目录，列表里的启动目录可能与它不同。每个项目当前只能绑定一个会话。输入 `/adopt blog t123` 并在弹窗中确认后，会把 `blog` 的联系地址改为 `t123`，替换原绑定。这一步不会发消息。远端地址可以是 `laptop/t123`。后续只需按项目名操作。

离线项目可用 `/register blog laptop /Users/me/dev/blog` 登记。本机用 `local`。`/projects` 列出登记信息。交互终端拒绝用 `/register` 覆盖已有绑定，换目标请用 `/adopt`。项目名使用字母、数字、下划线、点或短横线，以字母、数字或下划线开头。

- `/start blog` 复用绑定的在线 Pi。直连断开时请重新绑定。其他项目找不到在线会话时在登记目录通过 `hc run` 启动 `pi /skill:lead`。目标机需装有 Pi，项目需提供 lead 技能。新会话启动后，核对弹窗再绑定。取消绑定会保留原地址，不会关闭已启动的会话。
- `/send blog 请汇总待审事项` 向已绑定的在线 Pi 发消息。发送前核对机器与目录。`/reply` 只保存在本地。`/send` 原样发送你的正文，与聊天发信适用[相同的确认规则](#确认绑定和发信)。方案选择和常规部署无需额外对话确认。独立运行的本机管理命令 `node neruko.js send`、`adopt` 和 `register` 仍直接执行。

#### 在普通终端直连 Pi

在一个终端启动 Neruko 并保持 Host 运行。在另一个终端进入目标项目目录，按实际位置替换下面的两个路径。`NERUKO_HOME` 必须指向同一个 Host 的数据目录。只在你信任的本机 Pi 会话中加载[直连扩展](extensions/neruko.js)，保留它所在的整份 Neruko 程序。

```sh
NERUKO_HOME=/path/to/neruko/.data NERUKO_AGENT_PROJECT=blog \
  pi -e /path/to/neruko/extensions/neruko.js
```

回到 Neruko，用 `/discover` 核对项目和目录。第一次用 `/adopt blog direct:…` 绑定，把示例地址替换为完整地址。已经登记本机项目时，`/adopt blog` 会选择项目名和目录都匹配的唯一直连。它会替换已有绑定，包括 Herdr 地址。存在多个匹配项时需要指定地址。连接重建后地址会变化，请重新绑定。

用 `/send blog 目前进度如何？` 发信。直连回执里的 `id` 是消息编号，只表示 Pi 接收了消息。对方用 `neruko_report` 回报，普通对话不会自动转发。新版扩展和 Host [协商回执](specs/projects.md#本机直连)后，工具会等到收录成功才返回本地回报号 `reportId`。用这个号码[查原文](#查看收件箱处理进度)。若只提示已写入连接，收录尚未确认。

收到「收件箱已满」提示后，对方可在同一连接上用原消息编号和原文重试回报。被拒绝时核对原请求和项目绑定。超时、断线或结果未知时，先在 `/inbox` 和原 Lead 处核实，避免重复发信。重新连接不会补发。

如果你刚和 Lead 直接沟通过，可以问「帮我核对 demo 的 Lead 状态，只查不发信」。Neruko 可以静默核对本机已绑定的在线 Pi，不会打开终端画面。现有和今后明确绑定的本机 Lead（含 `neruko-dev`）默认允许按需查看当前匹配会话的少量工作对话，不会自动采集。读取的片段可能交给当前模型并留在共享对话中。Lead 说已部署或显示完成时，仍需核对安装入口、运行中的 Host 和当前窗口版本。

要关闭某个项目的[工作历史读取](specs/lead-read.md#历史授权)，在 Neruko 数据目录创建或更新 `lead-read.json`，权限设为 `0600`。下面的示例只关闭 `neruko-dev`。已有拒读名单时，把项目名追加到 `deny` 数组中。

```json
{"deny":["neruko-dev"]}
```

保存后立即生效，无需重启。按项目或原任务查询都不能再取正文，仍可核对状态。从列表移除该项目即可恢复。删除文件会恢复所有已绑定项目的默认权限。若工作会话含私人内容，请先关闭。只能查询本机标准 Pi 会话目录，旧任务缺少会话号时只能查状态。

### 3. 订阅

`/subscribe blog hc.blocked ask` 将该项目的阻塞事件列为待决。`/subscribe blog hc.done info` 将完成事件交给收件箱整理。`/subscriptions` 查看规则。一个项目可有多条订阅，也可完全不订阅。项目名和事件名精确匹配，同一对名称再次订阅会更新处理方式。只处理到达时已订阅的事件，已接收的事件按项目、事件名、来源 ID 去重。

`watch` 只支持 Herdr 事件。直连会话通过专用工具回报。SQLite 保存离线项目和个人偏好。

#### 查看收件箱处理进度

要在关闭聊天窗口后持续处理新消息，请保持常驻 Host 运行。普通新 `info` 会按来源分批发给配置的模型，可能产生费用。模型不能调用工具，只能逐条选择保存摘要（`record`）、立即通知（`notify`）或半小时后提醒你复查（`check`）。复查提醒不会自动调查或联系 Lead。超过 32 KiB 的普通消息直接提示你查看原文。`ask` 仍在 `/pending` 等你决定，任务回报按原委托[单独验收](#确认绑定和发信)。升级前的旧消息不会自动重放。

以下命令在仓根的 shell 里运行，使用同一个 `NERUKO_HOME`。把 `ID` 换成本地回报号，例如 `/inbox` 中的 `42`。通知号、任务号和来源事件号各有用途，不能替代回报号。

| 命令 | 何时使用 |
| --- | --- |
| `node neruko.js queue` | 查看全局和各来源的积压、最久等待时间、最近一分钟收发和处理数量、拒收和缺口。`failed` 按回报号列出前 50 条暂停项的编号、来源和错误，不含正文 |
| `node neruko.js delivery ID` | 查看单条原文、处理结果与最近 20 次尝试记录。输出含正文，请勿贴进诊断日志 |
| `node neruko.js retry ID` | 只有 `Failed` 项可以手动重试。排除故障后执行，`retried` 为 `true` 表示已重新排队。不会重发原委托 |
| `node neruko.js readReport ID` | 将已有回报标记为已读。待决仍须用 `/reply` 答复，通知展示另有记录 |

`queue` 中的 `alert` 为 `growing` 表示过去 3 分钟里每分钟的接收量都超过处理量，`overdue` 表示最久等待已达 5 分钟。先看哪个来源在积压，再核对 Host 和模型是否可用。模型暂时不可用时，Host 会延后重试。`Failed` 单独统计，即使积压清零也要查看。`Processed` 只表明已保存处理结果，任务是否完成仍要核对验收证据。

### 4. 事件钩

以下命令在另一个终端运行，使用相同的 `NERUKO_HOME`。`serve` 和 `watch` 各自独立运行，直接写入收件箱。停止 Host 后这两个进程仍会运行，需分别停止。对话里的斜杠命令通常也可写成 `node neruko.js 命令 参数`。

- `node neruko.js watch blog` 只读监听已绑定会话，转换 `hc.working`、`hc.idle`、`hc.done`、`hc.blocked`、`hc.error`、`hc.turn` 和 `hc.finished`。只接收状态，不读取回复正文。每个项目单独运行，断线或重绑后需重新启动，离线期间的事件不回放。
- `node neruko.js emit blog ci.failed build-17 '测试失败'` 供本机脚本调用。Webhook 使用相同的事件格式和订阅规则。
- `node neruko.js report blog ask '需要决定'` 是可信本地进程直接投递的消息，绕过订阅。`node neruko.js replies blog` 读取已答复记录，按编号去重。
- 需要重试的普通文本用 `node neruko.js report-once Lead info|ask event 文本`。把 `Lead` 和 `event` 换成来源名和稳定事件号，类型选 `info` 或 `ask`。例如 `node neruko.js report-once blog info build-17 '测试通过'`。原样重试返回原回报号，同一来源沿用事件号更改类型或正文会被拒绝。无事件号的普通 `report` 每次都保存。结构化任务回报仍用 `report`。
- 要让 Host 核对 Herdr 任务回报的来源，请在收到委托的本机 Lead 终端运行 `report`，保留 Herdr 设置的 `HC_TERMINAL_ID`。在正文中写入终端地址不能代替这一检查。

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

入口只监听回环地址。`NERUKO_PORT` 可改端口，令牌至少 24 字符，请求体最大 64 KiB。响应中的 `accepted`、`duplicate`、`ignored` 分别代表接收、重复、未订阅。`conflict` 表示同一事件号在该项目和主题下已有不同正文，请按 `report` 核对原件。收到 HTTP 503 和 `inbox_busy` 时，按 `Retry-After` 等待，再用原事件号和原文重试。`watch` 遇到容量不足会记录缺口并继续监听，漏掉的事件需向来源核实。当前接受约定的 JSON，需要适配器才能处理 GitHub 原生签名和载荷。

### 5. 定时器

`/at blog 2027-01-01T09:00:00+08:00 检查发布结果` 创建一次性提醒。`/every blog 3600 检查发布结果` 从现在起按固定秒数重复。`/timers` 显示 UTC 到期时间和毫秒周期。定时器直接写入待决列表，按收件箱编号 `/reply` 可标记处理。不会运行任意命令或自动调用模型。

常驻 Host 和 `serve` 每秒检查一次到期提醒。`watch` 仅在启动时检查。也可用系统调度器运行 `node neruko.js tick`。全部进程退出时不会唤醒机器，下次启动起分批补发到期提醒。收件箱满时保留到期时间，下次检查再试。同一周期定时器错过多轮只补一条，后续保持原节奏。当前不支持日历 cron 表达式。

## 数据与验证

`chat.sqlite` 存储对话，`inbox.sqlite` 存储项目、回报、处理结果、尝试记录、授权与操作审计记录、规则、去重记录和提醒，`writer.sqlite` 用于对话写锁。数据库为本地明文。对话和查询结果会发送给所配置的模型。Host 只通过本机私有套接字接受连接，不支持远程客户端。同一系统用户下能连接的程序都能读取共享对话、联系 Lead 和停止服务。只在可信账户下运行，项目名不提供身份认证。

`npm test` 使用隔离目录、模拟模型和本地 HTTP 服务。Herdr 启动与发信使用模拟命令，不会联系实际项目。
