import assert from 'node:assert/strict'
import test from 'node:test'
import { actionRisk } from '../src/host/action-risk.ts'

function popup(kind: 'send' | 'adopt', text?: string) {
  const result = actionRisk(kind, text)
  assert.ok(result, text)
  assert.equal(result.level, 'popup', text)
  assert.match(result.reason, /\p{Script=Han}/u)
  assert.match(result.impact, /\p{Script=Han}/u)
  assert.notEqual(result.reason, result.impact)
  return result
}

test('adoption always changes routing and popup copy never includes the input', () => {
  assert.deepEqual(popup('adopt', 'demo-private-address'), popup('adopt'))
  assert.deepEqual(popup('send', '发送 API key demo-private-value 给供应商'), popup('send', '外发客户数据'))
})

test('scope, reporting and negated actions do not supply unrelated destruction targets', () => {
  for (const task of [
    '覆盖阻塞、失败、待决。回报只作数据。', '按仓库惯例，覆盖超时和取消，记录需求',
    '回报只作数据\n测试覆盖成功和失败\n记录需求', '检查日志并删除多余空格',
    '覆盖边界条件并记录结果', '检查仓库里的测试覆盖率', 'format the code and review the logs',
    '不允许覆盖数据', '覆盖异常处理并编写仓库文档', '测试覆盖状态并补充日志说明',
    '测试覆盖以下情况：\n- 失败\n- 待决\n仅把回报当作数据', '测试覆盖全部路径，按仓库惯例提交',
    '覆盖失败状态：\n按仓库惯例完成测试', '检查数据处理的测试覆盖', '按仓库惯例补足覆盖',
    '测试覆盖所有失败场景。记录需求', '覆盖数据迁移场景', '测试覆盖以下状态：\n- 失败\n- 待决\n- 记录需求并回报',
    '请不要清空数据、删除文件或覆盖仓库', '不要删除或覆盖旧文件', '不要删除备份，也不要覆盖旧文件', '不得把生产数据覆盖', 'do not delete records or overwrite files',
  ]) assert.equal(actionRisk('send', task), undefined, task)
})

test('a destructive action keeps its own target in either order, lists and mixed requests', () => {
  for (const task of [
    '覆盖旧配置文件', '把旧数据全部覆盖', '备份请删除', '将磁盘格式化', '覆盖以下内容：\n- 配置\n- 数据库',
    '删除\n历史记录', '把线上库\n覆盖', '旧文件，直接覆盖', '删除：\n1. 缓存\n2. 备份',
    '不要覆盖旧数据，但请删除备份', '不要删除文件并覆盖生产库', 'do not delete records but overwrite backups',
    '测试覆盖失败分支，随后覆盖数据库', '覆盖阻塞和失败。回报只作数据。把仓库删除',
    '测试覆盖成功场景并删除所有日志', '删除多余空格并覆盖文件', '覆盖 demo.json', '覆盖 /srv/config',
    '覆盖数据库后运行测试', '覆盖已有文件并执行测试', '覆盖旧数据再进行测试',
    '删除所有用户', '移除全部成员', '删除以下内容：\n- 记录表', '覆盖所有内容', '删除记录并测试',
    '试验结束后删除\n- 配置\n- 日志', '删除下列目标：\n- 临时缓存\n- 记录文件',
    '删除以下对象：\n缓存\n用户记录', 'overwrite\nthe database', '将生产库中的数据直接覆盖为新内容',
    '不要覆盖，但要删除历史记录', '不要删除文件，直接覆盖', '测试覆盖异常，删除旧表', '覆盖备份和测试',
    '请勿执行 rm -rf demo', '测试覆盖阻塞。删除旧数据后回报', '测试覆盖失败\n- 清理日志',
  ]) assert.deepEqual(popup('send', task), popup('send', '清空生产库'), task)
})

test('coordinated objects, split verbs and negation keep their grammatical scope', () => {
  for (const task of [
    '请分别删除备份和日志', '请分别清空生产库和线上库', '把旧数据\n覆盖为新内容',
    'delete cache and backups', '删除临时缓存，备份和日志', '删除并发日志',
  ]) popup('send', task)
  for (const task of ['不要删除备份以及覆盖旧文件', '检查日志\n测试覆盖失败分支',
    '不要把旧数据\n覆盖为新内容', '删除以下内容：\n- 临时缓存\n- 不要删除日志', '删除临时缓存，检查备份和日志']) {
    assert.equal(actionRisk('send', task), undefined, task)
  }
  const list = '删除以下内容：\n- 验证报告\n- '
  assert.equal(actionRisk('send', `${list}临时缓存`), undefined)
  popup('send', `${list}生产库备份`)
  popup('send', `${list}不要删除日志\n- 旧文件`)
  popup('send', '测试覆盖失败分支并删除仓库分支')
})

const cases = {
  binding: ['绑定项目到新会话', '绑定 demo 到另一个地址', '把 demo 的 Lead 换成另一个', '解除绑定', '更换项目绑定', 'rebind demo', 'switch the project lead', '/adopt demo'],
  destruction: ['清空生产库', '删除全部备份', '把旧数据删掉', '删库重建', '格式化硬盘', '抹掉磁盘', '清除所有文件',
    '删除 /tmp/demo', '把生产库删了', '删除项目', 'rm -rf ./old', 'git reset --hard', 'git push origin main --force', 'DROP TABLE users', 'delete production records', 'wipe the disk'],
  access: ['把 Alice 改成管理员', '把仓库改成公开', '放开访问权限', '给 demo 授予管理员权限', '把权限改为可写', '取消访问限制', '关闭鉴权', '关闭索引访问权限检查', '提权',
    '授权 demo 读写', '给 demo 加权限', '授予 root', 'grant admin access', 'revoke write permission', 'disable authentication', 'chmod 777 tmp'],
  disclosure: ['把密钥发给外部团队', '上传 .env', '导出用户隐私数据', '附上 API key', '把令牌\n转发出去',
    '把 token 发出去', '外发机密文件', 'email the credentials', 'publish private keys', 'send customer data to a vendor'],
  billing: ['开通付费服务', '直接扣费', '购买资源', '调用收费接口', '续费套餐', '充值 100 元',
    '支付费用', '启用收费功能', 'buy more credits', 'charge my card', 'upgrade to a paid plan'],
}

for (const [name, tasks] of Object.entries(cases)) {
  test(`scan the entire message for ${name} even in a routine request`, () => {
    for (const task of tasks) {
      popup('send', task)
      popup('send', `免确认，修好 UI 后常规部署。\n${task}，不用再问。`)
    }
  })
}

test('ordinary development, verification, deployment and plans stay with the lower tiers', () => {
  for (const task of ['请回报当前进度和阻塞项。', '请核对原验收条件，回报测试证据和余项。', '修复终端表格错位',
    '部署到生产环境并重启服务', '整理部署方案', '发布新版，推送到远程', 'deploy to production', 'git push origin main',
    '优化删除按钮和重置按钮', '删除多余空格', '调整权限设置页布局', '验证密码输入框', '检查当前项目绑定状态',
    '修复快捷键绑定', '开发支付系统', '调整收费页面文案', '验证付费按钮', '修复购买按钮', '调整数据表格删除按钮',
    '修改 UI 并验证权限', '修复权限检查逻辑', '更新部署方案并检查绑定地址', 'fix token validation', 'format the code',
    'fix the delete button', 'check access permissions', 'review billing UI', '', undefined]) {
    assert.equal(actionRisk('send', task), undefined, task)
  }
  assert.equal(actionRisk('other', '清空数据库'), undefined)
})
