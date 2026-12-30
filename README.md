<p align="center">
  <img src="assets/logo.png" width="320" alt="Neruko">
</p>

# Neruko

Neruko 是一个运行在终端里的个人 AI 助手，帮你在一个对话里跟进多个 Pi 项目。

## 我只跟 Neruko 聊

每个项目由自己的 Lead 负责。绑定博客项目后，可以直接说「请让 blog 的 Lead 检查部署结果」，再按 `Ctrl+G` [核对并确认](GUIDE.md#确认绑定和发信)。也可以输入 `/send blog 检查部署结果` 直接发送。

<p align="center">
  <img src="assets/architecture.png" width="600" alt="你在终端与 Neruko 对话，用 /send 指定要联系的项目 Lead，例如游戏开发、博客或公众号。">
</p>

## 哪些事会进收件箱？

项目回报、已订阅的事件和到期提醒都会汇到这里。你可以问 Neruko「今天有哪些事等我拍板？」

<p align="center">
  <img src="assets/inbox.png" width="600" alt="项目回报、已订阅的事件和到期提醒汇入本地收件箱，分为等待答复和仅记录两类。">
</p>

## 开始使用

在支持 Unix 域套接字的系统上安装 Node.js 24 或更新版本，按[使用指南](GUIDE.md)配置模型。在仓根运行 `npm ci` 安装依赖，再用 `npm start` 进入对话。

多个终端可以连接同一台机器上的 Neruko。`/quit` 只退出当前终端，本机服务（Host）继续运行。要停止共享服务，在仓根用相同的 `NERUKO_HOME` 运行 `node neruko.js stop`。

[产品路线图](ROADMAP.md) · [角色设定](NERUKO.md) · [MIT 许可证](LICENSE) · [第三方声明](specs/writing/sources.md)
