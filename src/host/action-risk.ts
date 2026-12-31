// Match throughout the message. A deployment or a request to skip confirmation
// must never short-circuit a later risk. Keep all popup copy independent of input.
const binding = /改绑|换绑|解绑|重新绑定|解除绑定|绑定.{0,24}(?:到|为)|(?:切换|更换|替换|修改|变更)\s*(?:项目绑定|会话|地址|绑定|lead)|(?<!检查|验证|核对|查看|查询)绑定\s*(?:项目|会话|地址|lead)|(?:lead|绑定地址|项目绑定)\s*(?:改为|换成|切换到)/i
const bindingCommand = /\/adopt\b|\b(?:rebind|unbind)\b|\b(?:bind|switch|replace|change|adopt)\b.{0,32}\b(?:lead|session|project|binding)\b/i

const destructiveCommand = /删掉|清空|删除(?!按钮|图标|文案).{0,80}(?:[\w.-]+\.\w+|表|分区)|删光|删库|删表|清库|清盘|清空表|销毁|擦除|抹掉|强推|强制推送|删除\s*(?:项目|[~/])|\b(?:mkfs|rm|rmdir|shred|wipe|erase)\b|\b(?:drop|truncate)\s+(?:table|database|schema)\b|\bdelete\s+from\b/i
const destructiveGit = /\bgit\s+(?:reset\s+--hard|clean\s+-\w*f|push\b.{0,100}?\s(?:-f|--force)\b)/i
const destroy = /(?:删除|删掉|删了|清空|清除|清理|重置|覆盖|格式化|移除)(?!按钮|文案|图标)|\b(?:delete|purge|destroy|truncate|format|overwrite|remove)\b(?!\s+button)/i
const stored = /数据|文件|目录|记录|备份|分区|磁盘|硬盘|生产库|线上库|仓库|分支|日志|历史|账号|账户|全部|所有|\b(?:data|databases?|db|files?|directories|directory|records?|backups?|disks?|drives?|tables?|logs?|branches|repositories|accounts?|everything)\b/i

const access = /(?:设置为|设为|设成|改为|改成|升为|提升为|添加为)\s*管理员|(?:仓库|项目)可见性|(?:改为|改成|设为)公开|提权|越权|授权给|授权.{0,24}(?:读|写|访问|执行)|授予|赋予|加权限|扩大权限|(?:禁用|关闭|取消|绕过|跳过)(?:访问限制|鉴权|认证|[^，。；\n]{0,18}权限检查|验证|安全检查)|\b(?:chmod|chown|sudo|grant|revoke)\b|\b(?:disable|bypass)\s+(?:auth\w*|security|access control)\b/i
const changeAccess = /(?:修改|变更|更改|调整|提升|提高|开放|放开|开启|开通|增加|添加|撤销|撤回|移除|取消|收回|降低)\s*(?:\S{0,16}的|访问|文件|读写|用户|目录|项目|管理员)?(?:权限(?!设置页|页|界面|按钮|文案)|管理员|访问权|读写权)|权限\s*(?:改为|改成|设为)/
const changeAccessEnglish = /\b(?:change|modify|elevate|give|enable|add|remove)\b.{0,32}\b(?:permissions?|privileges?|admin|root access|write access)\b/i

const sensitive = /密钥|秘钥|私钥|机密|密码|凭据|令牌|隐私|敏感|个人信息|用户信息|客户信息|客户名单|用户名单|个人数据|客户数据|用户数据|真实数据|通讯录|身份证|手机号|\.env\b|\b(?:tokens?|passwords?|secrets?|credentials?|api[ _-]?keys?|private keys?|cookies?|pii|(?:user|customer|personal|sensitive) data)\b/i
const disclose = /外发|发往|发出|发送|发给|发到|转发|传给|传到|上传|上报|共享|分享|公开|公布|导出|附上|贴出|贴到|贴至|推送|泄露|\b(?:send|forward|upload|email|export|publish|share|post|attach|disclose|expose)\b/i

const billing = /按量计费|产生费用|收取费用|(?:购买|下单|付款|扣款|扣费|充值|续费|转账|付费)(?!按钮|页|文案|界面|功能|模块)|收费(?:接口|服务|资源|项目)|(?:开通|启用|开始)(?:计费|收费)|支付\s*\d/i
const billingEnglish = /\b(?:buy|purchase|pay for|charge (?:my|the)|paid (?:plan|service|api|subscription)|renew (?:the )?subscription)\b/i

type Popup = { level: 'popup'; reason: string; impact: string }

function popup(reason: string, impact: string): Popup {
  return { level: 'popup', reason, impact }
}

export function actionRisk(kind: string, text?: unknown): Popup | undefined {
  if (kind === 'adopt') return popup('将绑定或更换项目 Lead。', '后续任务将发往新绑定的会话。')
  if (kind !== 'send' || typeof text !== 'string') return
  const message = text.normalize('NFKC').replace(/\p{Cf}/gu, '')
  if (binding.test(message) || bindingCommand.test(message)) return popup('任务涉及变更项目绑定。', '后续消息可能转到其他会话或无法投递。')
  if (destructiveCommand.test(message) || destructiveGit.test(message) || (destroy.test(message) && stored.test(message))) {
    return popup('任务涉及删除或覆盖数据。', '已有内容可能丢失且无法恢复。')
  }
  if (access.test(message) || changeAccess.test(message) || changeAccessEnglish.test(message)) {
    return popup('任务涉及变更访问权限。', '可能扩大操作范围或使现有用户失去访问权。')
  }
  if (sensitive.test(message) && disclose.test(message)) {
    return popup('任务涉及外发敏感信息。', '接收方可能获取并保留私密数据或凭据。')
  }
  if (billing.test(message) || billingEnglish.test(message)) return popup('任务涉及付费操作。', '可能产生扣款或持续费用。')
}
