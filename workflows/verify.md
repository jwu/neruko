# 验证与复验

在仓根验证代码、文档或研发入口时，根据改动选择下表中的检查。真实联调另按[自用演练](dogfood.md)执行。

1. **检查环境**。验证者运行 `just doctor` 查看 Node.js、npm、Pi 和 Herdr 版本。Node.js 至少为 24。新工作区用 `just init` 安装锁定依赖。工具缺失时列出受阻项，继续运行不依赖该工具的检查。
2. **记录候选**。验证者核对新增文件，排除私有资料。已提交版本记录完整 SHA。未提交时用 `just candidate` 计算 Git 跟踪文件和未忽略新文件的摘要。若缺少 Git 元数据，说明无法核实版本。
3. **验证改动**。验证者按表检查预期结果。对照同一候选的源码和实测记录核对[设计文档与开发文档](../specs/authoring.md#设计文档与开发文档)。用隔离样本复验变更涉及的接口示例和失败分支，标明未实现或未实测的部分。命令失败时记录退出码、触发输入与错误位置。文档改动另按[编写流程](authoring.md)核对样本与表述。

| 改动 | 命令 | 观察结果 |
| --- | --- | --- |
| 技能、角色、文档 | `just check-index` | [书写规范](../specs/authoring.md)中的标题、链接和步骤格式通过检查。技能发现须在新 Pi 中另验 |
| 对话、模型工具、CLI | `node --test tests/neruko.test.js` | 重开保留上下文，跨目录启动仍定位仓根，简报不夹带普通回报 |
| 对话订阅与恢复 | `node --test tests/conversation.test.js` | [可见历史窗口](../specs/conversation.md#提交与观察)、排队、去重、中止和工具输出隔离符合预期 |
| 全屏拖选复制 | [隔离复验](terminal-selection.md) | 对照反显和复制内容，检查弹窗遮挡、剪贴板回执与原有键鼠操作 |
| 交互终端 | `node --test tests/terminal.test.js tests/terminal-screen.test.js` | 全屏模式检查左右布局、固定输入行、缩放、草稿和退出恢复。逐行模式按窗口去重，显示排队与待决变化，同一次失败只提示一次。断线后检查[离线编辑和重连](../specs/terminal.md#断线恢复)，退出不触发共享中止 |
| 操作确认 | `node --test tests/{actions,operations,terminal-decision,neruko}.test.js` | 验证模型只能提议，取消无副作用，多端同时批准仅执行一次，地址变化拒绝投递，断线不重放。全屏核对长消息、草稿与粘贴 |
| 跨环境通信 | `node --test tests/agent-*.test.js tests/pi-link.test.js tests/projects.test.js tests/neruko.test.js` | 用临时数据、虚构项目和模拟模型验证只读查询、无 Herdr 直连、改绑、断线不重发和显式回报 |
| 按需预览 | `node --test tests/preview*.test.js` | 默认演示不请求真实模型。未启动时不回落到个人对话，重开保留已处理项，重置仅归档选定模式。另用终端和操作测试核对标识与项目限制 |
| 本机订阅恢复 | `node --test tests/client.test.js tests/host.test.js` | 按[恢复本机订阅](../specs/layout.md#恢复本机订阅)核对丢回执、旧连接迟到响应和取消等待。另一端回复旧待决项后，恢复首帧应移除该项，保留编号更大的待决项，并显示断线期间完成的回答 |
| Host 操作 | `node --test tests/operations.test.js` | 无效参数在写入前被拒绝，模拟 `hc` 阻塞时仍能读取待决列表，同一项目重复启动时复查绑定 |
| 本机连接与共享服务 | `node --test tests/host.test.js` | 按[生命周期](../specs/layout.md#生命周期与多端一致性)核对并发接入、断开后继续回答、跨进程待决刷新、重启恢复和临时 Host 退出 |
| 会话发现和消息投递 | `node --test tests/projects.test.js` | [目标变化](../specs/projects.md#联系条件)时拒绝错投 |
| Webhook、订阅、提醒 | `node --test tests/automation.test.js` | [去重](../specs/events.md#订阅与去重)、鉴权、补发和双连接轮询符合预期 |

4. **走查服务退出条件**。修改 Host 生命周期时，验证者在支持 Unix 域套接字的系统上用临时目录验证。以下命令会写入隔离数据库，管道只验证非交互模式。每次在仓根新开的 shell 中执行 `export NERUKO_HOME=$(mktemp -d)`，确认变量指向新目录再运行命令。若启动失败，记录错误并检查目录权限。
   - 运行 `printf '/quit\n' | node neruko.js chat`，等一秒后运行 `node neruko.js stop`，应收到已请求停止的提示。
   - 换一个新目录，将第一条命令改成 `node neruko.js pending`。应得到空列表。等一秒后运行 `node neruko.js stop`，应报告没有运行中的 Host。若仍收到停止回执，核对是否有其他客户端接入，记录进程退出时间。
5. **验证双端恢复**。修改交互式重连时，验证者在临时目录用模拟模型启动一个 Host，准备超过两个订阅窗口的虚构消息和两条待决项。让终端 B 直连，终端 A 通过仅用于测试的本机套接字代理连接同一 Host。
   - A 翻到两个窗口以前，输入「提醒我」，将光标移到「我」前，记下首行记录。B 提问，模拟模型暂缓回答。
   - 只断开 A 的代理。A 输入「一」并按 `Enter`，检查草稿仍为「提醒一我」，光标在第 9 列。允许模型回答，让 B 回复较早的待决项。
   - 恢复 A 的连接，核对首行记录、草稿和光标未变，待决数从 2 变为 1。按 `Ctrl+End`，检查问题和回答各出现一次，模型只收到一次请求。退出 A 后让 B 再提问，确认仍能收到回答。停止临时 Host，确认 B 可离线退出。若不符，分别记录断线前后屏幕和模拟请求次数。
6. **核对版本**。验证者运行 `just check`，再核对候选标识。离线测试使用模拟服务，不唤醒真实 Lead。候选变化时确认差异并复验。按[回报要求](../specs/lead.md#回报)列出通过、失败与未测范围。
7. **核对提交消息**。需要提交时，提交者在仓根运行 `git diff --cached`，对照暂存内容检查[英文标题和正文](../specs/writing/technical-writing.md#git-提交消息)。合并或压缩提交时，也要核对自动带入的标题和正文。
