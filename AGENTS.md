# Neruko 研发入口

默认用简体中文。[Git 提交消息](specs/writing/technical-writing.md#git-提交消息)的标题和正文使用英文。这里维护 Neruko 的程序与研发方式。用户使用说明见 [README](README.md)。[NERUKO.md](NERUKO.md) 是产品运行时人格，研发会话不扮演她。

在仓根启动 Pi，用 [/skill:lead](.agents/skills/lead/SKILL.md) 进入研发 Lead 模式。普通会话按任务选读，不自动接管其他会话。先看工作区和已有证据，保留无关改动。

| 任务 | 契约 | 执行入口 |
| --- | --- | --- |
| 初始化其他项目、整理跨仓经验或更新 Lead 模板 | [模板归属](specs/templates.md) | [模板维护](workflows/templates.md) |
| 编写或复核规范、工作流、角色与入口 | [书写规范](specs/authoring.md)、[文风](specs/writing/style.md) | [维护与走查](workflows/authoring.md) |
| 记录设计决策、随实现更新开发文档 | [设计文档与开发文档](specs/authoring.md#设计文档与开发文档) | [从需求到交付](workflows/change.md)、[验证](workflows/verify.md) |
| 设计新功能、配置项与扩展方式 | [核心原则](ROADMAP.md#核心原则)、[配置与扩展](specs/layout.md#配置与扩展) | [从需求到交付](workflows/change.md) |
| 调整 Neruko、Host 与执行端职责 | [职责审计](specs/host-audit.md)、[ADR-001](specs/adr-001.md) | [分阶段迁移](workflows/host-migration.md) |
| 修改全屏终端拖选复制 | [可见文字与选区](specs/terminal.md#可见文字与选区) | [复验拖选复制](workflows/terminal-selection.md) |
| 设计 TUI、App、WebUI 与核心接口 | [多端分层](specs/layout.md#多端分层) | [验证](workflows/verify.md) |
| 新增模块、调整目录或入口 | [代码布局](specs/layout.md) | [验证](workflows/verify.md) |
| 跟踪 GitHub Issue、看板和里程碑 | [研发跟踪](specs/github.md) | [分流与验收](workflows/github.md) |
| 拆分、委派和独立复核 | [角色与交接](specs/lead.md) | [从需求到交付](workflows/change.md) |
| 对话、人格、模型权限和持久化 | [对话](specs/conversation.md) | [验证](workflows/verify.md) |
| 设计多位 Lead 和跨用户协作 | [协作设计目标](ROADMAP.md#协作设计目标)、[本机信任范围](specs/authorization.md#本机信任范围) | [从需求到交付](workflows/change.md) |
| 只读调查 Herdr Lead | [读取范围](specs/lead-read.md) | [隔离验收](workflows/lead-read.md) |
| 维护可靠收件箱 | [接收与消费](specs/inbox.md) | [走查与复验](workflows/inbox.md) |
| 项目发现、启动、通信 | [项目与 Lead](specs/projects.md) | [验证](workflows/verify.md) |
| 任务事件 | [任务事件设计](specs/task-events.md)、[聊天播报](specs/task-briefs.md) | [任务事件开发](workflows/task-events.md)、[播报验证](workflows/task-briefs.md) |
| 订阅、事件、收件箱与提醒 | [事件与时间](specs/events.md) | [验证](workflows/verify.md) |
| 更新或回退本机 Host | [权限与数据](specs/authorization.md) | [部署流程](workflows/deploy.md) |
| Neruko 向自己的研发 Lead 提需求 | [权限与数据](specs/authorization.md) | [自用演练](workflows/dogfood.md) |

完整入口见 [specs](specs/README.md) 与 [workflows](workflows/README.md)。改骨架后运行 `just check-index`，交付前运行 `just check`。没有 just 时用 `npm test`。
