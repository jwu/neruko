# 验证与复验

在仓根验证代码、文档或研发入口时，根据改动选择下表中的检查。真实联调另按[自用演练](dogfood.md)执行。

1. **检查环境**。验证者运行 `just doctor` 查看 Node.js、npm、Pi 和 Herdr 版本。Node.js 至少为 24。新工作区用 `just init` 安装锁定依赖。工具缺失时列出受阻项，继续运行不依赖该工具的检查。
2. **记录候选**。验证者核对新增文件，排除私有资料。已提交版本记录完整 SHA。未提交时用 `just candidate` 计算 Git 跟踪文件和未忽略新文件的摘要。若缺少 Git 元数据，说明无法核实版本。
3. **验证改动**。验证者按表检查预期结果。命令失败时记录退出码、触发输入与错误位置。文档改动另按[编写流程](authoring.md)核对样本与表述。

| 改动 | 命令 | 观察结果 |
| --- | --- | --- |
| 技能、角色、文档 | `just check-index` | [书写规范](../specs/authoring.md)中的标题、链接和步骤格式通过检查。技能发现须在新 Pi 中另验 |
| 对话、模型工具、CLI | `node --test tests/neruko.test.js` | 重开保留上下文，跨目录启动仍定位仓根，简报不夹带普通回报 |
| 会话发现和消息投递 | `node --test tests/projects.test.js` | [目标变化](../specs/projects.md#联系条件)时拒绝错投 |
| Webhook、订阅、提醒 | `node --test tests/automation.test.js` | [去重](../specs/events.md#订阅与去重)、鉴权、补发和双连接轮询符合预期 |

4. **核对版本**。验证者运行 `just check`，再核对候选标识。离线测试使用模拟服务，不唤醒真实 Lead。候选变化时确认差异并复验。按[回报要求](../specs/lead.md#回报)列出通过、失败与未测范围。
