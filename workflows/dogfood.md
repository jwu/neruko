# Neruko 对接自己的研发 Lead

在隔离环境验证 Neruko 与研发 Lead 的任务交接时使用。操作者在仓根的同一个 shell 中执行示例，开始前核对[授权](../specs/authorization.md)。本例只要求检查研发入口。

## 建立本地通道

1. **隔离数据**。操作者创建临时目录并登记[本仓项目](../specs/projects.md#本仓登记)。预期返回本机仓根。任一步失败就停止演练，不执行后续命令。

```sh
export NERUKO_HOME=
NERUKO_HOME="$(mktemp -d)" &&
  node neruko.js self
```

2. **确认目标**。已有独立研发会话时，操作者以实际地址替换 `<地址>`，运行 `node neruko.js adopt neruko-dev <地址>`。否则运行 `node neruko.js start neruko-dev`。用 `node neruko.js projects` 核对[联系条件](../specs/projects.md#联系条件)，并确认目标 Pi 已加载 [Lead 技能](../.agents/skills/lead/SKILL.md)。位置变化、身份不明或启动失败时停止发信，核对可能已启动却未绑定的终端。

3. **发送任务**。操作者按[交接要求](../specs/lead.md#交接)指定唯一编号、目标和验收条件。显式附上回报目录，Herdr 启动的进程可能没有继承调用方的环境。确认发信结果，失败时先查原会话，避免重复派发。

```sh
id="dev-$(date +%s)"
node neruko.js send neruko-dev "[$id] 只读核对研发入口并运行 just check-index。不要改文件、提交或部署。请将结论、实测结果、余项用以下命令回报一次，替换最后的正文。NERUKO_HOME='$NERUKO_HOME' node neruko.js report neruko-dev info '[$id] 验证结果'"
```

## 回读与验收

4. **匹配回报**。研发 Lead 按[回报要求](../specs/lead.md#回报)写入同一收件箱。操作者运行 `node neruko.js inbox`，核对项目、任务号和证据。只有状态事件或没有对应正文时，先查原会话和目录。需要用户决策时，Lead 用 `ask` 代替 `info`。用户用 `/reply` 保存决定，另用 `/send` 传回。
5. **验收候选**。操作者对照原需求确认[验证结果](verify.md)。需要重启时先用独立目录验证新版本和回退办法。处理真实实例前另核[权限](../specs/authorization.md)。
