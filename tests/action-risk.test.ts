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
