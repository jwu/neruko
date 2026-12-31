# Neruko 对接自己的研发 Lead

在隔离环境演练或核对实际委托的交付时使用。以下命令只用于隔离演练。操作者在仓根的同一个 shell 中执行示例，开始前核对[授权](../specs/authorization.md)。本例只要求检查研发入口。

## 建立本地通道

1. **隔离数据**。操作者创建临时目录并登记[本仓项目](../specs/projects.md#本仓登记)。预期返回本机仓根。任一步失败就停止演练，不执行后续命令。

```sh
export NERUKO_HOME=
NERUKO_HOME="$(mktemp -d)" &&
  node neruko.js self
```

2. **确认目标**。已有独立研发会话时，操作者以实际地址替换 `<地址>`，运行 `node neruko.js adopt neruko-dev <地址>`。否则运行 `node neruko.js start neruko-dev`。用 `node neruko.js projects` 核对[联系条件](../specs/projects.md#联系条件)，并确认目标 Pi 已加载 [Lead 技能](../.agents/skills/lead/SKILL.md)。位置变化、身份不明或启动失败时停止发信，核对可能已启动却未绑定的终端。

3. **发送任务**。操作者按[交接要求](../specs/lead.md#交接)指定唯一编号、目标和验收条件。显式附上演练的回报目录，Herdr 启动的进程可能没有继承调用方的环境。确认发信结果，失败时先查原会话，避免重复派发。

```sh
id="dev-$(date +%s)"
node neruko.js send neruko-dev "[$id] 只读核对研发入口并运行 just check-index。不要改文件、提交或部署。请将结论、实测结果、余项用以下命令回报一次，替换最后的正文。NERUKO_HOME='$NERUKO_HOME' node neruko.js report neruko-dev info '[$id] 验证结果'"
```

4. **匹配回报**。研发 Lead 按[回报要求](../specs/lead.md#回报)写入同一收件箱。操作者运行 `node neruko.js inbox`，核对项目、任务号和证据。只有状态事件或没有对应正文时，先查原会话和目录。隔离演练到此结束。

## 回读与验收

1. **写清实际委托**。Neruko 按[本机研发委托](../specs/authorization.md#本机研发委托)写清交付范围。例如，虚构委托「[UI-04] 修复窄屏标题截断。用 40 列窗口验收，验收后在同一任务部署到本机，核对入口、Host 和当前 TUI 版本并复验标题」。若用户要求先做设计，就写「只交付设计，暂不部署」。
2. **核验实际交付**。Lead 在原任务内按[交付流程](change.md#评审与交付)执行。包含本机上线时，候选通过后继续部署和复验。遇到可自行处理的问题先修复，不能继续时说明阻塞、当前版本、用户影响和恢复条件。不要提前发 `finish`，否则后续普通阻塞事件会被拒绝。
3. **更新原播报**。Lead 按[任务事件格式](../specs/task-events.md#事件格式)逐项回报。未部署用 `not_deployed`，仅部分生效或无法核实时用 `unknown` 并写明实况，满足[本机上线判据](../specs/lead.md#本机上线)后才用 `deployed`。本机生效受阻用 `blocked`，在 `result` 的任务标签后写「本机生效受阻」和实际版本、原因。失败用 `failed`，确需用户决定才用 `ask`。后续本机回报沿用原任务号和同一[任务标签](../specs/task-briefs.md#如何识别任务)，换新 `eventId` 并递增 `sequence`。直连每个回执只能回报一次，Host 重启后原连接失效。切换前记下原任务编号和收件箱位置，切换后按[本机回报示例](task-events.md)用 `report` 提交结构化结果。先核实原回报是否已送达，绑定已变或任务已叫停时报告阻塞，不改绑、不重发。
4. **回读结果**。用 `/inbox` 核对原文和证据，确认全屏更新同一块播报，合发的其他任务仍保留各自结果。需要用户决策时，本机回报外层用 `ask` 代替 `info`。用户用 `/reply` 保存决定，另用 `/send` 传回。
