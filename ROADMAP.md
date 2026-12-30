# Neruko 产品路线图

长期目标是让用户只需和 Neruko 保持一段对话，就能知道各项目发生了什么、哪些事要自己决定，以及哪些结果已经核实。换一个终端或设备后，用户能接着做刚才的事。对话、项目回报和外部操作保留各自的权限边界。

## 核心原则

**开箱能用，按需配置，逐步扩展。** 配好模型等必要依赖后，用户可以直接开始对话。想改变一处体验时，只需设置这一项，删掉它就能恢复默认。以后新增能力，已有配置仍能沿用。设计新功能时，先说明默认体验、用户能单独改变什么，以及以后怎样添加同类能力。具体判据见[配置与扩展](specs/layout.md#配置与扩展)。

## 已有基础

目前只支持本机连接。交互式聊天断线后会等待重连，全屏终端会尝试恢复原阅读位置。Host 持有共享对话，终端通过客户端 SDK 提交消息、观察回答与待决列表。用户能登记项目、联系 Lead、订阅事件、设置提醒并保存决定。`/quit` 退出当前终端，`/abort` 影响共享对话。详见[使用指南](GUIDE.md)和[多端分层](specs/layout.md#多端分层)。这些是开发基线，发布与部署情况单独核对。

现有记忆来自持久化的对话。模型只能用 `lookup` 查询，外部投递需要显式操作。用户回复一条待决记录只会保存决定。项目状态事件本身不能证明工作已通过验收。

## 近期目标

[终端对话可连续使用](https://github.com/jwu/neruko/milestone/1)。在一个终端向上翻阅旧消息、编辑中文草稿时，另一个终端可以继续提问和处理待决。第一个终端即使中途断线，恢复连接后也能找到原来的阅读位置和光标，看到最新回答且没有重复提交。

近期工作按交互、历史和连接三条线推进。实现只面向同一可信用户的本机 Host。草稿保留在仍然运行的终端进程内。

| 工作项 | 前置 Issue |
| --- | --- |
| [确定终端对话的布局、焦点和键盘操作 #1](https://github.com/jwu/neruko/issues/1) | 无 |
| [通过 SDK 分页读取更早的可见消息 #2](https://github.com/jwu/neruko/issues/2) | 无 |
| [在终端分区显示消息、输入和实时进度 #3](https://github.com/jwu/neruko/issues/3) | #1 |
| [向上翻阅历史时保留阅读位置和草稿 #4](https://github.com/jwu/neruko/issues/4) | #2、#3 |
| [恢复本机连接后重新订阅对话和待决列表 #5](https://github.com/jwu/neruko/issues/5) | 无 |
| [断线重连后恢复终端阅读位置和未发送的草稿 #6](https://github.com/jwu/neruko/issues/6) | #4、#5 |

## 后续探索

以下是需要作出决定的产品方向。先用虚构项目和隔离样本验证，再决定是否加入交付范围。排序不代表发布日期。

- **人格与视觉**。[表达边界 #7](https://github.com/jwu/neruko/issues/7)、[视觉与无障碍 #8](https://github.com/jwu/neruko/issues/8)。延续[角色设定](NERUKO.md)，明确闲聊、简报、等待和失败时的表现。关闭装饰、使用窄屏或无色终端时仍能看清关键信息。
- **[长期偏好记忆 #9](https://github.com/jwu/neruko/issues/9)**。把用户明确认可的偏好与普通聊天区分开，先确定适用范围、查看、更正与删除方式。
- **主动协助**。[提醒与静默 #10](https://github.com/jwu/neruko/issues/10)、[跨项目摘要 #11](https://github.com/jwu/neruko/issues/11)、[决定与送达 #12](https://github.com/jwu/neruko/issues/12)。把跨项目进度归纳成有来源的摘要。只在适当时机提示需要决定的事，区分提醒、保存回复和实际送达。
- **[GitHub 跟进 #13](https://github.com/jwu/neruko/issues/13)**。先验证只读查询、时效和权限。Neruko 自身的[研发跟踪](specs/github.md)与产品读取其他项目是两项独立能力。
- **远程与多端**。[权限与撤销 #14](https://github.com/jwu/neruko/issues/14)、[WebUI #15](https://github.com/jwu/neruko/issues/15)、[原生 App #16](https://github.com/jwu/neruko/issues/16)。先确定身份、可见数据和撤销权限，复评 Chord，再考虑 WebUI 和原生 App。远程连接必须能单独撤销，客户端退出不影响共享工作。

## 如何判断进展

[Issues](https://github.com/jwu/neruko/issues) 保存范围和验收证据，[里程碑](https://github.com/jwu/neruko/milestones) 标明已纳入的交付项。路线图只随产品目标和范围变化更新。阶段完成前用两个终端走完上述场景，记录对应版本、实测结果和仍未覆盖的分支。
