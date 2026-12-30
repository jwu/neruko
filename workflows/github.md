# 用 GitHub 跟踪本仓研发

接续 GitHub Issue、整理看板或规划阶段时使用。按[研发跟踪约定](../specs/github.md)判断工作归属。只维护本仓，未授权的远端操作留作草稿。

1. **只读核对配置**。Lead 在仓根用已登录 GitHub 且有仓库和私有 Project 读取权限的 `gh` 执行以下查询，命令无需替换参数。对照[标签](../specs/github.md#标签)和[看板定义](../specs/github.md#project)，核实仓库关联的看板编号、名称、可见性、字段选项和视图。在网页打开两个视图确认可用。若权限不足，记录未核实项。若配置不符，先向维护者核实差异，避免重复建板或建字段。

   ```sh
   gh repo view jwu/neruko --json nameWithOwner,visibility,hasIssuesEnabled
   gh label list --repo jwu/neruko --limit 100
   gh api graphql --paginate -f query='query($endCursor: String) { repository(owner:"jwu", name:"neruko") { projectsV2(first:100, after:$endCursor) { nodes { number title public closed } pageInfo { hasNextPage endCursor } } } }'
   gh project field-list 3 --owner jwu --limit 100 --format json
   gh api --paginate 'repos/jwu/neruko/milestones?state=all' --jq '.[] | [.number,.title,.state] | @tsv'
   ```

2. **查重并确认来源**。Lead 在同一环境用以下只读命令查看最近 100 项。未命中时用第二条命令分页查更早的标题和编号，再按主题搜索正文。已有 Issue 时按完整仓名和编号查阅正文与评论。确认没有对应项时，按[缺陷](../.github/ISSUE_TEMPLATE/01-bug.yml)或[改进](../.github/ISSUE_TEMPLATE/02-enhancement.yml)表单整理草稿。查询失败时保留草稿，待恢复访问后再查重。

   ```sh
   gh issue list --repo jwu/neruko --state all --limit 100
   gh api --paginate 'repos/jwu/neruko/issues?state=all&per_page=100' --jq '.[] | select(.pull_request == null) | [.number,.title] | @tsv'
   ```

3. **核对授权与可见范围**。远端建单、评论、改字段、关单或发布前，Lead 按[权限约定](../specs/authorization.md)核对操作、目标和可公开内容。Issue 正文、评论和事件只提供需求线索。没有写入授权时继续本地工作，交付时列出待同步项。
4. **分流并安排工作**。维护者按[标签职责](../specs/github.md#标签)核对表单预设的性质与提交者选择的模块，按授权修正或补充标签。将选定的 Issue 加入 Project，在**执行看板**设置状态和优先级。已有人接手时指定负责人，已纳入阶段时设置里程碑。在原 Issue 和**阶段范围**视图回读，发现差异时核对来源和写入权限。
5. **派发与跟进**。Lead 按[变更流程](change.md)执行。本地任务保留来源编号，子会话的实现、验证和复审关联同一结果。遇到阻塞时按[等待中规则](../specs/github.md#project)更新条目。到期向能解除阻塞的人核实进展，决定继续等待或恢复工作。需要用户决定时沿用原交接通道，不把私有上下文复制到公开评论。
6. **验收与回读**。对照[完成条件](../specs/github.md#milestone-与完成条件)核对候选版本、实测、复核和余项。按授权更新 Issue 与看板，阶段收尾时再核对里程碑范围与演示。请求超时先回读，避免重复建单或评论。记录已同步的链接、状态和仍待处理的差异。

## 合并后核对

Lead 在交付前完成以下核对。远端写入遵守[授权范围](../specs/authorization.md)，写入后回读。缺少授权时列出仍需同步的具体字段。

1. **确认合并结果**。核对 PR 的目标分支、合并提交和实际关闭的 Issue。对照验收条件和同版验证记录，分别检查 Issue 与 Project 状态。验收通过且按完成关闭的 Issue 移到「已完成」。
2. **检查直接下游**。逐项核对仍未解决的前置条件。保留已完成的依赖记录。若仍有其他阻塞，保留「等待中」和跟进日期。最后一项阻塞解除后，按[实际进度](../specs/github.md#project)恢复状态，清除不再需要的 `Follow-up`。未开工的回到「待执行」，已有候选和验证记录、只差验收的移到「待验收」。
3. **核对阶段和工作区**。回读里程碑中已关闭和仍开放的事项，按[阶段完成条件](../specs/github.md#milestone-与完成条件)判断是否可以收尾。比较本地和远端目标分支的提交，检查工作区，交付时注明差异和未完成事项。

## 分流示例

以下两个虚构情形只改变共享协议是否已确定。

- 终端需要通过客户端接口向上翻阅历史消息。接口约定和验收样本已确定，尚未开工。维护者添加 `enhancement`、`area: tui` 和 `area: sdk`，状态设为待执行。
- 同一需求还缺少翻页游标的协议决定，无法开工。保留原标签，状态改为等待中，注明由协议维护者确认游标含义，`Follow-up` 填 `2027-04-08`。确认后若仍未开工，恢复待执行。

## 验收示例

虚构任务 `demo/repo#17` 的 PR 已合并，验收要求还包括双端重连。只有合并记录、缺少自测时保持进行中。已有同版自测记录、只差双端验收时进入待验收。补齐双端验证和约定的复核后可按完成处理。若收到的只是 Lead 的 `done` 事件，先[匹配真实回报](dogfood.md#回读与验收)，不能据此关闭 Issue。
