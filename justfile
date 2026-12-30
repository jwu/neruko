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
