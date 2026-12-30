[private]
default:
    @just --list

# 安装锁定依赖
init:
    npm ci

# 检查运行和协作工具
doctor:
    node --version
    npm --version
    pi --version
    hc --version

# 启动个人助手
dev:
    npm start

# 查看本机安装入口和运行中的 Host，不启动服务
deploy-status:
    @node scripts/deploy.js status

# 隔离安装并验证本地 main 上的已提交版本
[positional-arguments]
deploy-prepare revision="main":
    @node scripts/deploy.js prepare "$1"

# 切换到已验证版本并重启个人 Host
[positional-arguments]
deploy revision:
    @node scripts/deploy.js activate "$1"

# 重启到上一次的程序版本，保留当前数据
deploy-rollback:
    @node scripts/deploy.js activate rollback

# 准备当前工作区的独立预览，默认使用模拟模型
[positional-arguments]
preview mode="demo":
    @node scripts/preview.js start "$1"

# 进入已启动的预览
preview-chat:
    @node scripts/preview.js chat

# 在当前 Herdr 空间打开已启动的预览
preview-tab:
    @node scripts/preview.js tab

# 查看预览版本和运行状态
preview-status:
    @node scripts/preview.js status

# 只停止预览 Host
preview-stop:
    @node scripts/preview.js stop

# 停止后归档指定模式的预览数据，下次从头开始
[positional-arguments]
preview-reset mode:
    @node scripts/preview.js reset "$1"

# 离线体验历史翻阅
history-demo:
    @node scripts/history-demo.js

# 预览对话气泡，不连接 Host 或改动个人配置
[positional-arguments]
bubbles *args:
    @node scripts/bubbles.js "$@"

# 登记本仓研发项目，不启动会话
self:
    node neruko.js self

# 初始化项目 Lead，或预览、应用共享模板变更
[positional-arguments]
harness *args:
    node harness/cli.mjs "$@"

# 核对项目入口、角色和相对链接
check-index:
    node --test tests/harness.test.js

# 计算当前候选内容摘要
candidate:
    node scripts/candidate.js

# 运行全部离线测试
test:
    npm test

check: test
