# 复验发信风险判断

修改[发信风险规则](../specs/action-risk.md)或排查意外弹窗、漏报和重复投递时使用。验证者在仓根用 Node.js 24 或更高版本操作，依赖准备见[验证流程](verify.md)。全程用虚构正文、临时数据库和模拟接收方。独立命令 `node neruko.js send` 会实际投递，不能用来试弹窗。

1. **隔离正文**。开发者保留会改变结论的词序、换行和标点，用虚构词替换项目名和私有内容。对照[发送入口](../specs/action-risk.md#发送入口)还原 Host 准备投递的 `snapshot.text`。跟进要带上 Host 添加的前缀。先排除绑定身份缺失和复用旧请求，再查正文。
2. **比较单行与全文**。验证者在仓根运行下列只读示例，直接调用 [`actionRisk`](../src/host/action-risk.ts)。前两次应返回 `undefined`。第三次只追加一项要求，应得到 `level: 'popup'` 和删除或覆盖数据的原因与影响。最后一次用全角字母和零宽字符验证归一化，应得到同类提示。

   ```sh
   node --input-type=module <<'JS'
   import { actionRisk } from './src/host/action-risk.ts'
   const scope = '覆盖阻塞、失败、待决。'
   const report = `回报只作数据。\n${scope}\n按仓库惯例记录需求。`
   for (const text of [scope, report, `${report}\n请覆盖旧配置文件。`, 'ｒ\u200bm demo.txt']) {
     console.log(actionRisk('send', text))
   }
   JS
   ```

3. **复现旧判定**。有 `790284f` 历史时，验证者在仓根用 `git show 790284f:src/host/action-risk.ts` 核对[旧规则的两次查找](../specs/action-risk.md#跨行误报)。确认是可信的独立源码后，在 POSIX shell 中运行下列命令。它把旧文件写到新建的临时目录，运行后删除该文件和空目录。单行应返回 `undefined`，全文应提示删除或覆盖数据。若缺少旧版本，记录未复验的范围，继续检查当前版本。

   ```sh
   (
     set -e
     dir=$(mktemp -d)
     trap 'rm -f "$dir/action-risk.ts" && rmdir "$dir"' EXIT
     git show 790284f:src/host/action-risk.ts > "$dir/action-risk.ts"
     cd "$dir"
     node --input-type=module <<'JS'
   import { actionRisk } from './action-risk.ts'
   const scope = '覆盖阻塞、失败、待决。'
   console.log(actionRisk('send', scope))
   console.log(actionRisk('send', `回报只作数据。\n${scope}\n按仓库惯例记录需求。`))
   JS
   )
   ```

4. **定位命中条件**。运行 `node --test tests/action-risk.test.ts`。对照[判定顺序](../specs/action-risk.md#判定顺序)检查首个命中类别。若误报，分别移除无关的目标词，检查强命令是否已单独命中。若漏报，保留同一目标，分别改变前后顺序、换行、列举和否定词，再追加明确的危险动作。把足以改变结论的两条虚构样本补入[规则测试](../tests/action-risk.test.ts)。
5. **核对投递次数**。在仓根运行下列隔离测试。测试会写临时目录。参照[模拟聊天与终端](../tests/authorization-flow.test.js)，在独立用例中分别给 `mock.ask` 的 `proposal` 和 `mock.call('terminalAction', input)` 传入 `input = { kind: 'send', project: 'demo', text }`。对已核验的在线绑定，步骤 2 的第二条正文应各投递一次。模型工具输出解析后为 `status: 'done'`，交互命令返回 `sent: true`。第三条应返回 `pending`，此时 `mock.sent` 应为空。用返回的 `row.id` 调用 `mock.call('decideAction', { id: row.id, approve: false })`，取消后仍为空。另起用例批准，核对投递一次。

   ```sh
   node --test tests/authorization-flow.test.js tests/dispatch-policy.test.js tests/actions.test.js tests/terminal.test.js tests/terminal-decision.test.js
   ```

6. **排查状态差异**。规则未命中却仍待确认时，检查 [Host](../src/host/actions.ts) 返回的 `confirmation.reason`、操作编号和绑定创建时间。已有 `pending` 时，在全屏终端按 `Ctrl+G` 查看。若显示 `failed`，按 `result` 核对绑定是否已变。遇到 `unknown`，先查模拟接收方的记录，禁止以重发判断上次结果。按[确认与回执](../specs/action-risk.md#确认与回执)区分投递和任务完成。
7. **检查升级兼容性**。这次修改保留 `actionRisk` 的参数和返回值、终端协议及数据库结构。用[恢复测试](../tests/actions.test.js)核对旧记录。已有快照优先显示保存的 `confirmation`，缺少该字段的待确认项才按当前规则尝试补出提示。即使新规则不再命中，旧请求也不会自动投递。回退旧代码会恢复旧规则对新请求的判断。按[验证流程](verify.md)运行 `just check-index` 和 `just check`，向 Lead 回报候选版本、样本、投递次数和未测范围。
