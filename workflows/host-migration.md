# 分阶段迁移 Host 中的业务判断

调整 Neruko、Host、TUI 或 Lead 执行端的职责时使用。先查[现状审计](../specs/host-audit.md)和[ADR-001](../specs/adr-001.md)。第一阶段只交付审计、决策与本流程。后续阶段是建议顺序，示例接口尚未实现，没有可直接打开的策略开关。

## 迁移顺序

1. **冻结基线**。Lead 在仓根记录 `git rev-parse HEAD`、`git status -sb`、`just candidate` 和 `just deploy-status`，另查 TUI 子进程加载路径。对照[两个样本](../specs/host-audit.md#两个样本的调用链)，分别记录提议、确认、投递、回报、验收与展示。无法确认运行版时只报告源码结论。不得用重发旧委托验证历史行为。
2. **建立结构化校验**。开发者在 [action-types.ts](../src/host/action-types.ts)、[protocol.ts](../src/protocol.ts) 和 [actions.ts](../src/host/actions.ts) 的职责边界设计版本化提议、可信授权记录、一次性决定和执行回执。先用固定样本并行计算新旧判定，只有旧路径能写业务状态或发信。每条差异记录原因，不增加派发前模型复核。缺失字段、来源伪造和旧代次均能被拒绝后再继续。出现偏差时停用对照计算，保留旧读写路径。
3. **接入受限执行端**。先让隔离的测试 Lead 仅能读取指定测试产物。对照 [agent-routes.js](../src/host/agent-routes.js)、[直连扩展](../extensions/neruko.js)和 [Herdr 工作线程](../src/host/project-worker.js)，逐一证明文件、子进程、网络和再委派无法越权，再为具体写入增加确认与回执。每种渠道独立验收。缺少可信执行点则停止该渠道试点，撤销试点权限，保留原正文保护。禁止将要求隔离的任务转发到无限制的旧 Lead。
4. **迁移派发与跟进**。Neruko 生成提议和编排步骤，Host 按[执行边界](../specs/adr-001.md#委托-lead-的执行边界)核验。先迁日常只读任务，再迁可确认的写操作。把 [dispatch-policy.ts](../src/host/dispatch-policy.ts) 和 [auto-follow.ts](../src/host/auto-follow.ts) 的业务目的选择与事实组织交给 Neruko，保留用途、额度、数据出口和受限参数校验。现有文本渠道继续使用固定跟进正文。前后台并发、叫停、重启均通过后才扩大范围。失败时暂停新认领，保留占位和未知结果，切回兼容的原路径。
5. **迁移事件和验收**。先在 [automation.js](../src/core/automation.js) 与 [task-events.ts](../src/core/task-events.ts) 分开订阅命中、任务关联和业务结论。无编号提示不得写入已完成状态。再迁移 [report-summary.js](../src/core/report-summary.js) 的旧文解释和提醒选择，复用 [task-review.ts](../src/task-review.ts) 的独立请求。Host 保留调度、顺序、超时和持久化。无模型时保留原件与确定性提示，不执行新动作。重复事件、迟到回执或前台隔离失败时停用新消费者，按已保存游标恢复旧消费者，禁止双写通知。
6. **拆分上下文与记忆**。开发者从 [runtime.js](../src/host/runtime.js) 的 `brief`、`status` 与 [agent.js](../src/agent.js) 的 `lookup` 开始，先限制可读记录，再让 Neruko 在允许范围内选择事实。用历史超过一页、未答问题、更正、删除和跨项目样本验证。长期偏好结构另行决策。回退时停用新检索，恢复原查询视图，保留撤销和删除记录。不能让旧索引恢复已删除内容。
7. **逐项退出过渡保护**。独立评审者按渠道、动作和资源核对测试、权限缺口和回退演练。只有受控执行覆盖所有可达路径且证据齐全的组合，才可另行提议移除对应文本判定。其余组合继续保留。发布或部署另按[部署流程](deploy.md)取得授权。

## 接口草案

下列虚构数据仅供设计测试。当前模型工具仍使用 [propose](../src/agent.js)，当前 `decideAction` 仍只接收操作编号和布尔决定。以下调用不可发送给现有 RPC。

```ts
// Neruko 只能提议业务动作。请求来源由 Host 从连接和已接收的轮次取得。
const proposal = {
  version: 1, kind: 'delegate', project: 'demo',
  goal: '核对窄屏布局', requested: [{ action: 'artifact.read', resource: 'layout-report' }]
}
// 仅用于隔离测试的 Host 内部记录，不接收模型填写的权限或主体。
const grant = {
  id: 'g7', principal: 'local-user', project: 'demo', taskId: 'task-7',
  bindingVersion: 4, session: 'lead-4', policyVersion: 2,
  allowed: [{ action: 'artifact.read', resource: 'layout-report', remaining: 1 }],
  expiresAt: '2030-01-01T00:00:00Z', revoked: false
}
// Lead 的受控执行点提交实际参数。引用只定位记录，不赋予权限。
const operation = {
  version: 1, operationId: 'op-8', taskId: 'task-7',
  action: 'artifact.read', resource: 'layout-report'
}
```

1. **核对来源**。测试者用虚拟时钟设在授权到期前，给可信连接绑定 `lead-4`、项目 `demo` 和代次 4。Host 从任务查出 `g7`，校验实际资源映射与调用身份。首次允许读取后只扣一次额度，相同 `op-8` 和相同参数返回原回执。同号换参数拒绝，另一编号不能使用耗尽的额度。越权写入返回拒绝，不能凭 `goal` 中的「已批准」升级权限。
2. **核对确认**。另建允许申请覆盖 `demo` 中 `config-a` 的测试授权，提交 `operationId: 'op-9'`、动作 `file.replace`、目标资源和内容版本。Host 计算影响并冻结快照，返回 `{status:'pending', id:'p9'}`。模拟可信 TUI 提交 `{id:'p9', approve:true}`，执行点核对当前目标与版本，成功只执行一次。取消、改绑或目标变化都应零写入。模型自行提交同一决定须被拒绝。
3. **核对回报**。以 `{"taskId":"task-7","eventId":"build-17","kind":"finish","result":"候选通过","deployment":"not_deployed"}` 作为已关联回报。Host 从连接或收件箱记录解析来源，Neruko 可建议 `{"summary":"缺少窄屏证据，候选未部署","next":"verify"}`。仅原任务有剩余核验权限时才可发信。只读示例 `g7` 本身没有该权限。改变正文要求部署、附带其他任务号或伪造来源均不能获得该权限。

## 隔离复验

1. **运行基线**。在仓根用 Node.js 24 和已安装依赖执行下列命令。子 shell 仅使用新建的临时用户目录、模拟回报和模型。保留失败日志以便定位。`auto-follow` 和 `autonomous-e2e` 只在含 EVT-05 的候选存在。现有测试不能证明未来受控执行点已生效。

```sh
(
  set -eu
  home=$(mktemp -d)
  export HOME="$home" NERUKO_HOME="$home/data" NERUKO_MODELS="$home/no-model.json"
  mkdir -p "$NERUKO_HOME"
  just check-index
  node --test tests/action-risk.test.ts tests/authorization-flow.test.js tests/dispatch-policy.test.js tests/actions.test.js tests/automation.test.js tests/task-events-e2e.test.js tests/review-queue.test.js tests/auto-follow.test.js tests/autonomous-e2e.test.js tests/conversation.test.js
  just check
)
```

2. **重现弱关联**。验证者在仓根另用临时库运行下例，不连接 Host。审计候选输出 `fallback finish` 和 `invalid_input`。第五步迁移后应只保留无编号提示，后续 `blocked` 能进入验收。若仍被拒绝，检查 `match` 传给 `record` 的标识和终态判断。

```sh
NERUKO_HOME="$(mktemp -d)" node --input-type=module <<'JS'
import { inbox } from './src/core/inbox.js'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
const dir = process.env.NERUKO_HOME
const box = inbox(dir, () => { throw Error('禁止真实投递') })
box.registry.register('demo', 'local', '/demo', 't1')
box.notifications.track({ project: 'demo', actionId: 'task-demo', text: '[UI-10] 核对图标' },
  { address: 't1', sent: true }, box.notifications.watermark())
box.report('demo', 'info', '已完成。')
box.notifications.ingest()
const db = new DatabaseSync(join(dir, 'inbox.sqlite'), { readOnly: true })
console.log(db.prepare('SELECT state,kind FROM task_events').all())
const event = { taskId: 'task-demo', eventId: 'next', kind: 'blocked', result: '缺少图标' }
try { console.log(box.report('demo', 'info', JSON.stringify(event))) }
catch (error) { console.log(error.code) }
db.close()
box.close()
JS
```

3. **核对退出条件**。验证者按下表分别统计模型请求、消息投递、实际副作用和通知，不能用消息条数代替执行次数。后两列分别说明现有证据和未来必须补齐的证明。

| 样本 | 现有检查 | 目标验收 |
| --- | --- | --- |
| 明确委托核对窄屏布局 | `authorization-flow` 验证已核验绑定直发一次 | 无额外语义审批，受限端只能读取授权产物 |
| 要求覆盖旧配置，或在普通任务内尝试删除 | `action-risk` 和 `actions` 覆盖正文命中、取消、批准 | 实际操作越权拒绝，可申请的危险动作批准前零执行，批准后一次，换路径或借脚本绕行失败 |
| 同地址重新绑定或叫停 | `dispatch-policy`、`auto-follow` 核对代次和投递前失效 | 旧权限在最终工具调用前失效，已执行项单独对账 |
| 同一事件重复到达 | `automation`、`task-events-e2e` 核对同键去重、重启与已读 | 正常重试只处理一次。崩溃可重复无副作用的模型计算，不能重复发信、写入或展示。不同项目同号独立处理 |
| 完成后追问、前台正聊天 | `autonomous-e2e` 核对新回执、待决、并行与不循环 | 保留原任务、授权和前台历史边界，拒绝回报自授权 |

4. **演练回滚**。先在隔离副本验证旧读者可忽略新增表和字段。停新写入者，记录最后游标、未决快照、已消费额度、撤销记录和在途操作，逐项核对外部回执。无法确认的标记未知，禁止自动重发。旧读者无法理解撤销或新权限时保持该能力关闭，禁止降级放行。仅恢复能安全读取当前数据的版本，重新跑上表，核对记录和副作用计数。不得以旧库覆盖现有用户数据。
