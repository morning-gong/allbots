# WorkBuddy 国内版：项目经理并发派单

这个接入只调用 WorkBuddy / CodeBuddy 的腾讯官方本地 CLI。不读取桌面会话令牌、不借用 API Key、不打开企业云沙箱。CLI 与桌面登录可能不通用；首次运行需在自己认可的腾讯官方客户端完成登录。不要把密码或凭据贴到项目配置或聊天。

## 查模型并生成路线

在仓库目录运行：

    $env:WORKBUDDY_CLI_ENTRY = '官方 CLI 的脚本或可执行文件完整路径'
    node bin/agent-autoloop.ts project workbuddy-models

也可以把完整路径作为 workbuddy-models 的最后一个参数。输出里的 models 是这个 CLI 公布的具体 ID（不含 Auto）；routes 可直接合入项目配置。不要把独立 CodeBuddy 安装列出的模型当作 WorkBuddy 桌面订阅权益。确认为 WorkBuddy 国内站授权后，再运行最小任务。每个模型一条路线、同一个订阅用同一个预算池；如由 WorkBuddy 当经理，池中还需留出规划和需要的复核次数。

    "pools": { "tencent": 10 },
    "maxConcurrent": 8

maxConcurrent 适用于项目全部模型；默认仍是 2，可设 1 到 32。八个具体模型都已授权时，想同时验证八个，就设置至少 8 个槽、准备八个无依赖且分别绑定 allowedRoutes 的任务。依赖/预算不足的任务不会硬发。腾讯端并发上限和额度按实测；本机能同时启动不代表服务端接受全部请求。

## 安全与验收

- 只交付文本；不给 Agent 启用 MCP，不绕过权限，不加兜底模型；不会把模型选择回显当作成功。只有成功终态并明确证明使用指定模型、报告来源为 WorkBuddy 国内站的结果才收下。
- 不从调用环境带入 API Key / API Base 等覆盖变量。只用干净的官方登录配置；本项目不为自接 API 付费。账单以腾讯侧为准。
- 如登录、模型授权或并发测试失败，记录具体型号或返回状态，保留其他路线独立完成，不自动改成 Auto。用不含私人资料的短文本分别测试，再做同一批并发验收。
- 官方资料：https://cloud.tencent.com/document/product/1831/137026 （CLI 选模型）；https://cloud.tencent.com/document/product/1831/137040 （无头输出）；https://cloud.tencent.com/document/product/1831/140759 （独立的企业 ACP，不等于桌面订阅）。

本地回归：node --test tests/workbuddy-agent.test.ts tests/project-manager.test.ts
